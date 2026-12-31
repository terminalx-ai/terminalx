import { startPicking } from "@/lib/rowSelection";
import { fileManager } from "@/lib/platform";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { Project, SessionEntry } from "@/types/session";

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke, convertFileSrc: (path: string) => path }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@/icons", () => new Proxy({}, { has: () => true, get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : (props: Record<string, unknown>) => <svg {...props} />) }));
vi.mock("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: React.ReactNode }) => children,
  WithTooltip: ({ children }: { children: React.ReactNode }) => children,
  Tooltip: ({ children }: { children: React.ReactNode }) => children,
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => children,
  TooltipContent: () => null,
  Kbd: ({ children }: { children: React.ReactNode }) => <kbd data-slot="kbd">{children}</kbd>,
  KbdGroup: ({ keys }: { keys: string[] }) => <span data-slot="kbd">{keys.map((k, i) => <kbd key={i}>{k}</kbd>)}</span>,
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
// Confirmations are the app's own dialog (PRO-400): one request object, answered true or false.
vi.mock("@/lib/confirm", () => ({ confirmInApp: vi.fn(), chooseInApp: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: vi.fn() }));
vi.mock("./AppShell", () => ({ TITLEBAR_INSET: 78 }));
vi.mock("@/components/account/AccountSidebarEntry", () => ({ AccountSidebarEntry: ({ compact }: { compact?: boolean }) => (compact ? <span data-testid="sidebar-account-compact" /> : null) }));
vi.mock("@/lib/automations", () => ({ useAutomationStore: () => ({ automations: [], runs: {} }) }));

const { ProjectRail } = await import("./ProjectRail");
const { orderConversations } = await import("./SessionSidebar");
const { rowStatusPill, rowStatusText, wantsAmong } = await import("./RowStatusWord");
const { SESSION_STATUSES } = await import("@terminalx/portable/sessionStatus");
const store = await import("@/lib/sessions");
const prefs = await import("@/lib/prefs");
const selection = await import("@/lib/rowSelection");
const privacy = await import("@/lib/dataPrivacy");

const chatsPath = "/store/Chats";
const projects: Project[] = [{ path: "/repos/web", name: "web", kind: "git" }];
const session = (id: string, projectPath: string, modified: string, extra: Partial<SessionEntry> = {}): SessionEntry => ({
  id, projectPath, cwd: projectPath, title: `Session ${id}`, created: modified, modified, pinned: false, archived: false, worktreeRemoved: false, activeTab: `${id}-tab`,
  tabs: [{ id: `${id}-tab`, title: `Talk ${id}`, harness: "claude", model: "", permissionMode: "auto", status: "idle", created: "", modified: "" }],
  ...extra,
});
let sessions: SessionEntry[];

beforeEach(async () => {
  // Folds are remembered; each test starts from the defaults.
  prefs.setPrefs({ sidebarLayout: "simple", sidebarSections: {}, branchSessions: "sidebar" });
  mocks.invoke.mockReset().mockImplementation(async (command: string, args?: unknown) => {
    if (command === "data_privacy_status") return { enabled: false, managed: false };
    if (command === "list_projects") return { projects, lastSelected: null };
    if (command === "list_sessions") return sessions;
    // As the backend answers: the sessions as they are now, archived or back.
    if (command === "set_sessions_archived") {
      const { sessionIds, archived } = args as { sessionIds: string[]; archived: boolean };
      sessions = sessions.map((entry) => (sessionIds.includes(entry.id) ? { ...entry, archived, autoArchived: false } : entry));
      return sessionIds.map((id) => sessions.find((entry) => entry.id === id)!);
    }
    if (command === "list_harnesses") return [];
    if (command === "chats_dir") return chatsPath;
    if (command === "list_workspaces") return [{ path: "/repos/web", name: "web", branch: "main", head: "abc", isMain: true, managed: false, uncommitted: 0, additions: 0, deletions: 0, unpushed: 0, ahead: 0, behind: 0 }];
    return undefined;
  });
  // AppShell normally loads native policy before mounting these components.
  await privacy.refreshDataPrivacy();
});
afterEach(cleanup);

const mount = (visibility?: Partial<import("./ProjectRail").SidebarVisibilityConfig>) => render(<TooltipProvider><ProjectRail onHide={() => {}} onOpenSettings={() => {}} onOpenAccount={() => {}} onOpenHome={store.openHome} onNewSession={() => {}} onOpenIssues={() => {}} onOpenAgents={store.openAgents} onOpenAutomations={() => {}} onOpenSkills={() => {}} onSearch={() => {}} visibility={visibility} /></TooltipProvider>);
const rowsIn = (element: HTMLElement) => within(element).getAllByRole("listitem").map((row) => row.querySelector("[data-row-place]")?.getAttribute("data-row-place"));

async function boot(list: SessionEntry[]) {
  sessions = list;
  await act(async () => {
    await store.bootSessions();
    await store.refreshEverything();
  });
}

describe("new-chat entry points", () => {
  it("announces live runtime status without legacy manual status alongside the branch row's accessible name", async () => {
    await boot([session("here", "/repos/web", new Date().toISOString(), { manualStatus: "in_review" })]);
    mount();
    const row = screen.getByRole("button", { name: "main, Talk here" });
    const desc = document.getElementById(row.getAttribute("aria-describedby") ?? "")?.textContent ?? "";
    expect(desc).toBeTruthy();
    expect(desc).not.toContain("Status:");
    expect(desc).not.toContain("In review");
  });

  it("opens the composer from the New session destination and a project's +, without creating a session", async () => {
    await boot([session("here", "/repos/web", new Date().toISOString())]);
    const onNewSession = vi.fn();
    render(<TooltipProvider><ProjectRail onHide={() => {}} onOpenSettings={() => {}} onOpenAccount={() => {}} onOpenHome={store.openHome} onNewSession={onNewSession} onOpenIssues={() => {}} onOpenAgents={() => {}} onOpenAutomations={() => {}} onOpenSkills={() => {}} onSearch={() => {}} /></TooltipProvider>);
    // The titlebar keeps Home and Search on the left, then Hide sidebar at the right end.
    expect(within(screen.getByTestId("sidebar-titlebar")).getAllByRole("button").map((button) => button.getAttribute("aria-label"))).toEqual(["Home", "Search", "Hide sidebar"]);
    fireEvent.click(within(screen.getByRole("toolbar", { name: "Destinations" })).getByRole("button", { name: "New session" }));
    expect(onNewSession).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "New session in web" }));
    expect(store.getSessionStore()).toMatchObject({ view: "new", newSessionChat: false, newSessionPreset: { projectPath: "/repos/web", cwd: null }, selectedSessionId: null });
    expect(mocks.invoke.mock.calls.some(([command]) => ["create_session", "create_quick_chat"].includes(command))).toBe(false);
  });
});

describe("Home navigation (#1103)", () => {
  it.each(["simple", "list"] as const)("returns from a session by mouse and keyboard in the %s sidebar", async (sidebarLayout) => {
    const { useShortcut } = await import("@/lib/hotkeys");
    function HomeShortcut() {
      useShortcut("app.home", store.openHome);
      return null;
    }
    await boot([session("here", "/repos/web", "2026-11-05T00:00:00Z")]);
    prefs.setPrefs({ sidebarLayout, shortcuts: {} });
    store.selectSession("here");
    mount();
    render(<HomeShortcut />);
    const home = screen.getByRole("button", { name: "Home" });
    expect(home.getAttribute("aria-pressed")).toBe("false");
    expect(home.getAttribute("aria-keyshortcuts")).toBe("Control+Alt+0");
    expect(home.querySelector("kbd")).toBeNull();
    fireEvent.click(home);
    expect(store.getSessionStore().view).toBe("home");
    expect(store.getSessionStore().selectedSessionId).toBeNull();
    expect(home.getAttribute("aria-pressed")).toBe("true");

    act(() => store.selectSession("here"));
    expect(home.getAttribute("aria-pressed")).toBe("false");
    fireEvent.keyDown(window, { key: "0", code: "Digit0", ctrlKey: true, altKey: true });
    expect(store.getSessionStore().view).toBe("home");
    expect(store.getSessionStore().selectedSessionId).toBeNull();
    expect(home.getAttribute("aria-pressed")).toBe("true");
    expect(store.getSessionStore().sessions).toHaveLength(1);
  });
});

describe("Overview navigation (PRO-183, PRO-384)", () => {
  it.each(["simple", "list"] as const)("returns from a session in the %s sidebar when Overview visibility is enabled", async (sidebarLayout) => {
    await boot([session("here", "/repos/web", "2026-11-05T00:00:00Z")]);
    prefs.setPrefs({ sidebarLayout });
    store.selectSession("here");
    mount({ showOverview: true });
    const home = screen.getByRole("button", { name: /^Overview/ });
    expect(home.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(home);

    expect(store.getSessionStore().view).toBe("agents");
    expect(store.getSessionStore().selectedSessionId).toBeNull();
    expect(home.getAttribute("aria-pressed")).toBe("true");
    expect(store.getSessionStore().sessions).toHaveLength(1);
  });
});

describe("a project's picture", () => {
  it("is the picture of whoever owns the repository on GitHub, until it has a look of its own", async () => {
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args?: unknown) => {
      if (command === "github_identity") return { login: "trade100x", source: "ssh", email: null, repo: "acme-inc/web" };
      return base(command, args);
    });
    await boot([session("here", "/repos/web", new Date(Date.UTC(2026, 9, 1)).toISOString())]);
    mount();
    const web = screen.getByRole("group", { name: "web" });
    const avatar = await within(web).findByTestId("project-avatar");
    expect(avatar.getAttribute("src")).toBe("https://github.com/acme-inc.png?size=32");
    expect(avatar.getAttribute("title")).toBe("On GitHub as acme-inc/web");
    // The project's first lookup refreshes native metadata for this policy generation.
    expect(mocks.invoke.mock.calls.filter(([command]) => command === "github_identity").map(([, args]) => args)).toEqual([{ projectPath: "/repos/web", refresh: true }]);
  });
});

describe("a project's fold", () => {
  it("folds its branches away by the chevron at the row's end and remembers it, the picture staying put", async () => {
    const at = (n: number) => new Date(Date.UTC(2026, 9, n)).toISOString();
    await boot([session("here", "/repos/web", at(1)), session("there", "/repos/web", at(2), { branch: "dev" })]);
    mount();
    const web = screen.getByRole("group", { name: "web" });
    expect(within(web).getAllByRole("listitem").length).toBeGreaterThan(0);
    const fold = within(web).getByRole("button", { name: "Collapse web" });
    expect(fold.getAttribute("aria-expanded")).toBe("true");
    await act(async () => { fireEvent.click(fold); });
    // The rows stay in the tree so they can slide away; folded, they are hidden from readers and keyboards alike.
    const branches = within(web).getByTestId("project-branches");
    expect(branches.getAttribute("aria-hidden")).toBe("true");
    expect(branches.hasAttribute("inert")).toBe(true);
    expect(branches.getAttribute("class")).toContain("grid-rows-[0fr]");
    expect(within(web).getByRole("button", { name: "Expand web" }).getAttribute("aria-expanded")).toBe("false");
    // Folded, the chevron points at the name; the fold is kept with the other sidebar sections.
    expect(within(web).getByTestId("project-fold").getAttribute("class")).toContain("-rotate-90");
    // The chevron is the row's last control, after the hover actions; the picture is never faded out for it (PRO-373).
    const header = within(web).getByRole("button", { name: "Expand web" }).parentElement!;
    expect(header.lastElementChild).toBe(within(web).getByRole("button", { name: "Expand web" }));
    expect(header.querySelector("[data-row-actions]")!.compareDocumentPosition(header.lastElementChild!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(prefs.getPrefs().sidebarSections["project:/repos/web"]).toBe("collapsed");
    await act(async () => { fireEvent.click(within(web).getByRole("button", { name: "Expand web" })); });
    expect(within(web).getByTestId("project-branches").getAttribute("class")).toContain("grid-rows-[1fr]");
  });
});

describe("what says that sessions wait for you", () => {
  const waiting = () => {
    const entry = session("waits", "/repos/web", "2026-11-05T00:00:00Z");
    return { ...entry, tabs: entry.tabs.map((tab) => ({ ...tab, status: "waiting" as const })) };
  };

  it("is Overview's row, with no second line for it in the list", async () => {
    await boot([waiting()]);
    mount();
    expect(screen.getByRole("button", { name: /^Overview, .*needs? you/i }).querySelector(".bg-warning")).toBeTruthy();
    expect(screen.queryByTestId("needs-you-line")).toBeNull();
  });

  it("is the line above the list where the sidebar has no Overview", async () => {
    await boot([waiting()]);
    mount({ showOverview: false });
    expect(screen.queryByRole("button", { name: /^Overview/ })).toBeNull();
    expect(screen.getByTestId("needs-you-line").textContent).toContain("1 session needs you");
  });
});

describe("project context menus (PRO-187)", () => {
  it.each(["right-click", "Shift+F10", "menu button"])("opens the project's actions with %s", async (input) => {
    await boot([session("here", "/repos/web", "2026-11-05T00:00:00Z")]);
    mount();
    const title = screen.getByRole("button", { name: "web" });
    if (input === "right-click") fireEvent.contextMenu(title);
    else if (input === "Shift+F10") fireEvent.keyDown(title, { key: "F10", shiftKey: true });
    else fireEvent.click(screen.getByRole("button", { name: "Project menu for web" }));
    const menu = await screen.findByRole("menu");
    // The designed project menu (02.14, PRO-386), with the project's appearance and pipeline kept beside its settings.
    const { shortcutKeys } = await import("@/lib/hotkeys");
    const { joinKeycaps } = await import("@/lib/shortcuts");
    const keys = (action: Parameters<typeof shortcutKeys>[0]) => joinKeycaps(shortcutKeys(action));
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent?.trim())).toEqual([
      `New session${keys("app.newSession")}`, `Start from a branch, issue or PR…${keys("app.startFrom")}`,
      "Project page", "Set up repository", "Project settings", "Shared memory", "Scripts and actions", "Name and appearance", "Autopilot…", "Open in",
      "Transfer to another machine…",
      "Pin project", "Hide projectHidden from the sidebar; sessions keep running", "Remove project…The folder on disk is left as it is.",
    ]);
    fireEvent.keyDown(within(menu).getByRole("menuitem", { name: "Open in" }), { key: "ArrowRight" });
    fireEvent.click(await screen.findByRole("menuitem", { name: fileManager }));
    const { revealItemInDir } = await import("@tauri-apps/plugin-opener");
    expect(revealItemInDir).toHaveBeenCalledWith("/repos/web");
  });

  it.each(([
    "simple", "list",
  ] as const).flatMap((sidebarLayout) => [false, true].map((linked) => ({ sidebarLayout, linked }))))("shares the conversation's ⋯ actions with right-click and Shift+F10 in the $sidebarLayout sidebar (linked: $linked)", async ({ sidebarLayout, linked }) => {
    await boot([session("here", "/repos/web", "2026-11-05T00:00:00Z", {
      branch: "main", worktreeName: "feature",
      ...(linked ? { issue: { provider: "github", id: "187", identifier: "#187", title: "Context menus", url: "https://github.com/acme/web/issues/187" }, issueWork: { private: true } } : {}),
    })]);
    prefs.setPrefs({ sidebarLayout });
    mount();
    const title = screen.getByRole("button", { name: sidebarLayout === "simple" ? "main, Talk here" : "Talk here" });
    const items = (menu: HTMLElement) => [...menu.querySelectorAll('[role^="menuitem"]')].map((item) => ({
      role: item.getAttribute("role"), label: item.textContent?.trim(), checked: item.getAttribute("aria-checked"),
    }));
    fireEvent.click(screen.getByRole("button", { name: "Menu for Talk here" }));
    let menu = await screen.findByRole("menu");
    const expected = items(menu);
    expect(await screen.findByRole("menuitem", { name: /^Remove workspace…/ })).toBeTruthy();
    fireEvent.keyDown(screen.getByRole("menuitem", { name: "Issue and pull request" }), { key: "ArrowRight" });
    expect(await screen.findByRole("menuitem", { name: linked ? "Unlink #187" : "Link to issue…" })).toBeTruthy();
    expect(screen.getByRole("menuitemcheckbox", { name: "Don’t share this session" }).getAttribute("aria-checked")).toBe(String(linked));
    for (const input of ["right-click", "Shift+F10"]) {
      fireEvent.keyDown(menu, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      if (input === "right-click") fireEvent.contextMenu(title);
      else fireEvent.keyDown(title, { key: "F10", shiftKey: true });
      menu = await screen.findByRole("menu");
      expect(items(menu), input).toEqual(expected);
    }
  });
});

describe("project menu and listing (PRO-386)", () => {
  it("surfaces archived-only projects through the pinned Archived footer disclosure row without inline project clutter", async () => {
    await boot([session("old", "/repos/web", "2026-11-05T00:00:00Z", { archived: true })]);
    mount();
    expect(screen.queryByTestId("only-archived")).toBeNull();
    const entry = screen.getByTestId("sidebar-archived-entry");
    expect(within(entry).getByTestId("sidebar-archived-count").textContent).toBe("1");
    fireEvent.click(entry);
    expect(store.getSessionStore().showArchived).toBe(true);
    expect(await screen.findByTestId("sidebar-archived-view")).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Talk old/ })).toBeTruthy();
    fireEvent.click(screen.getByTestId("sidebar-archived-back"));
    expect(store.getSessionStore().showArchived).toBe(false);
  });

  it("opens Start from a branch, issue or PR, and each settings page, for the project", async () => {
    await boot([session("here", "/repos/web", "2026-11-05T00:00:00Z")]);
    const { onProjectSettingsRequest } = await import("@/lib/projectAdded");
    const requested = vi.fn();
    const stop = onProjectSettingsRequest(requested);
    mount();
    const pick = async (name: string) => {
      fireEvent.click(screen.getByRole("button", { name: "Project menu for web" }));
      fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: new RegExp(`^${name}`) }));
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    };
    const before = store.getSessionStore().startFromRequest;
    await pick("Start from a branch, issue or PR…");
    expect(store.getSessionStore()).toMatchObject({ view: "new", newSessionPreset: { projectPath: "/repos/web", cwd: null }, startFromRequest: before + 1 });
    await pick("Project settings");
    await pick("Scripts and actions");
    expect(requested.mock.calls).toEqual([["/repos/web", "general"], ["/repos/web", "scripts"]]);
    stop();
  });

  it("hides a project from the sidebar, and its hidden line shows it again", async () => {
    let hidden = false;
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args?: unknown) => {
      if (command === "list_projects") return { projects: [{ ...projects[0], hidden }], lastSelected: null };
      if (command === "update_project") {
        hidden = !!(args as { patch: { hidden?: boolean } }).patch.hidden;
        return { ...projects[0], hidden };
      }
      return base(command, args);
    });
    await boot([session("here", "/repos/web", "2026-11-05T00:00:00Z")]);
    mount();
    fireEvent.click(screen.getByRole("button", { name: "Project menu for web" }));
    await act(async () => fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: /^Hide project/ })));
    expect(mocks.invoke).toHaveBeenCalledWith("update_project", expect.objectContaining({ patch: { hidden: true } }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "web" })).toBeNull());
    fireEvent.click(within(screen.getByTestId("hidden-projects")).getByRole("button", { name: /1 hidden project/ }));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Show web in the sidebar" })));
    expect(await screen.findByRole("button", { name: "web" })).toBeTruthy();
  });
});

describe("the conversation list", () => {
  it("puts each conversation under the project it is linked to, a chat by the repo its agent works in, and the rest under Chats", async () => {
    const at = (n: number) => new Date(Date.UTC(2026, 9, n)).toISOString();
    await boot([
      session("chat", chatsPath, at(3)),
      session("work", "/repos/web", at(2), { worktreeName: "fix-login", branch: "raccoon/fix-login" }),
      session("here", "/repos/web", at(1)),
      session("gone", chatsPath, at(4), { archived: true }),
      session("follow", chatsPath, at(0), { link: { path: "/repos/web", branch: "feature/new-work" } }),
    ]);
    mount();

    // Under a project, a conversation alone on its branch is named by the branch.
    const web = screen.getByRole("group", { name: "web" });
    expect(within(web).getAllByRole("button", { name: /, Talk/ }).map((row) => row.getAttribute("aria-label"))).toEqual([
      "raccoon/fix-login, Talk work",
      "main, Talk here",
      "feature/new-work, Talk follow",
    ]);
    expect(rowsIn(screen.getByRole("region", { name: "Chats" }))).toEqual(["Talk chat"]);
  });

  it("names the branch a conversation in the shared checkout worked on, not where another one has since switched it", async () => {
    const at = (n: number) => new Date(Date.UTC(2026, 9, n)).toISOString();
    // The checkout is on main now; one conversation started on release, one last worked on dev.
    await boot([
      session("kept", "/repos/web", at(2), { branch: "release" }),
      session("moved", "/repos/web", at(1), { branch: "release", link: { path: "/repos/web", branch: "dev" } }),
    ]);
    mount();
    const web = screen.getByRole("group", { name: "web" });
    expect(within(web).getAllByRole("button", { name: /, Talk/ }).map((row) => row.getAttribute("aria-label"))).toEqual(["release, Talk kept", "dev, Talk moved"]);
  });

  it("opens the composer on a branch from its row without creating a session", async () => {
    const at = (n: number) => new Date(Date.UTC(2026, 9, n)).toISOString();
    await boot([
      session("here", "/repos/web", at(1)),
      session("gone-branch", "/repos/web", at(2), { branch: "old" }),
      session("tree", "/repos/web", at(3), { worktreeName: "fix-login", branch: "raccoon/fix-login", cwd: "/repos/web/.worktrees/fix-login" }),
    ]);
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args?: unknown) => {
      if (command === "list_harnesses") return [{ id: "claude", name: "Claude", available: true }];
      if (command === "create_session") return session("new", "/repos/web", at(3));
      return base(command, args);
    });
    await act(async () => { await store.refreshHarnesses(); });
    mount();
    const web = screen.getByRole("group", { name: "web" });
    const runBranchAction = async (rowLabel: string, itemLabel: string) => {
      fireEvent.contextMenu(within(web).getByRole("button", { name: rowLabel }));
      await screen.findByRole("menu");
      await act(async () => { fireEvent.click(await screen.findByRole("menuitem", { name: itemLabel })); });
    };
    await runBranchAction("main, Talk here", "New session on main");
    expect(store.getSessionStore().newSessionPreset).toEqual({ projectPath: "/repos/web", cwd: "/repos/web" });
    // A branch checked out nowhere keeps its base branch until the first prompt.
    await runBranchAction("old, Talk gone-branch", "New workspace from old");
    expect(store.getSessionStore().newSessionPreset).toEqual({ projectPath: "/repos/web", cwd: null, fromBranch: "old" });
    // A worktree's branch has its folder, listed or not.
    await runBranchAction("raccoon/fix-login, Talk tree", "New session on raccoon/fix-login");
    expect(store.getSessionStore().newSessionPreset).toEqual({ projectPath: "/repos/web", cwd: "/repos/web/.worktrees/fix-login" });
    expect(mocks.invoke.mock.calls.some(([command]) => command === "create_session")).toBe(false);
  });

  it("ticks the branch icon of a branch whose commits are in the default branch", async () => {
    const at = (n: number) => new Date(Date.UTC(2026, 9, n)).toISOString();
    const base = mocks.invoke.getMockImplementation()!;
    const checkout = (branch: string, state: string) => ({ path: `/repos/web/.worktrees/${branch}`, name: branch, branch, head: "abc", isMain: false, managed: true, uncommitted: 0, additions: 0, deletions: 0, unpushed: 0, ahead: 0, behind: 0, state });
    mocks.invoke.mockImplementation(async (command: string, args?: unknown) => {
      if (command === "list_workspaces") return [...(await base(command, args)), checkout("done", "merged"), checkout("open", "unmerged")];
      return base(command, args);
    });
    await boot([
      session("done", "/repos/web", at(1), { branch: "done", worktreeName: "done", cwd: "/repos/web/.worktrees/done" }),
      session("open", "/repos/web", at(2), { branch: "open", worktreeName: "open", cwd: "/repos/web/.worktrees/open" }),
    ]);
    mount();
    const web = screen.getByRole("group", { name: "web" });
    expect(within(web).getAllByRole("button", { name: /, Talk/ }).map((row) => row.getAttribute("aria-label"))).toEqual(["open, Talk open", "done (merged), Talk done"]);
  });

  it("ticks a branch merged with a merge commit too, but not a new one that has nothing of its own yet", async () => {
    const at = (n: number) => new Date(Date.UTC(2026, 9, n)).toISOString();
    const base = mocks.invoke.getMockImplementation()!;
    const tree = (name: string, head: string) => ({ path: `/repos/web/.worktrees/${name}`, name, branch: name, head, isMain: false, managed: true, uncommitted: 0, additions: 0, deletions: 0, unpushed: 0, ahead: 0, behind: 0, state: "clean" });
    mocks.invoke.mockImplementation(async (command: string, args?: unknown) => {
      if (command === "list_workspaces") return [...(await base(command, args)), tree("landed", "bbb"), tree("fresh", "aaa")];
      return base(command, args);
    });
    const made = { fetched: true, warning: null, commit: "aaa" };
    await boot([
      session("landed", "/repos/web", at(2), { branch: "landed", worktreeName: "landed", cwd: "/repos/web/.worktrees/landed", worktreeBase: made }),
      session("fresh", "/repos/web", at(1), { branch: "fresh", worktreeName: "fresh", cwd: "/repos/web/.worktrees/fresh", worktreeBase: made }),
    ]);
    mount();
    const web = screen.getByRole("group", { name: "web" });
    expect(within(web).getAllByRole("button", { name: /, Talk/ }).map((row) => row.getAttribute("aria-label"))).toEqual(["landed (merged), Talk landed", "fresh, Talk fresh"]);
  });

  it("adds a project or connects an SSH host from the Projects header", async () => {
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args?: unknown) => {
      if (command === "discover_ssh_hosts") return [];
      return base(command, args);
    });
    await boot([session("a", "/repos/web", new Date(Date.UTC(2026, 9, 1)).toISOString())]);
    mount();
    const trigger = screen.getByRole("button", { name: "Add a project" });
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    expect((await screen.findAllByRole("menuitem")).map((item) => item.textContent?.trim())).toEqual([
      "Open local project",
      "Open GitHub project",
      "Quick start",
      "Connect SSH host…",
    ]);
    fireEvent.click(screen.getByRole("menuitem", { name: "Connect SSH host…" }));
    expect(await screen.findByRole("dialog", { name: "Open SSH host" })).toBeTruthy();
  });

  it("names a worktree by what its agent has checked out there now, a bare commit included", async () => {
    const at = (n: number) => new Date(Date.UTC(2026, 9, n)).toISOString();
    const base = mocks.invoke.getMockImplementation()!;
    const tree = (name: string, branch: string | null, head: string) => ({ path: `/repos/web/.worktrees/${name}`, name, branch, head, isMain: false, managed: true, uncommitted: 0, additions: 0, deletions: 0, unpushed: 0, ahead: 0, behind: 0 });
    mocks.invoke.mockImplementation(async (command: string, args?: unknown) => {
      if (command === "list_workspaces") return [...(await base(command, args)), tree("panda", null, "3657040abcdef"), tree("crane", "feat/other", "abc1234")];
      return base(command, args);
    });
    await boot([
      session("panda", "/repos/web", at(2), { branch: "raccoon/panda", worktreeName: "panda", cwd: "/repos/web/.worktrees/panda" }),
      session("crane", "/repos/web", at(1), { branch: "raccoon/crane", worktreeName: "crane", cwd: "/repos/web/.worktrees/crane" }),
    ]);
    mount();
    const web = screen.getByRole("group", { name: "web" });
    expect(within(web).getAllByRole("button", { name: /, Talk/ }).map((row) => row.getAttribute("aria-label"))).toEqual(["detached at 3657040, Talk panda", "feat/other, Talk crane"]);
  });

  it("calls a worktree by its conversation's title until its branch has a name somebody gave it", async () => {
    const at = (n: number) => new Date(Date.UTC(2026, 9, n)).toISOString();
    const base = mocks.invoke.getMockImplementation()!;
    const tree = (name: string, branch: string, placeholder: boolean) => ({ path: `/repos/web/.worktrees/${name}`, name, branch, head: "abc1234", isMain: false, managed: true, placeholder, uncommitted: 0, additions: 0, deletions: 0, unpushed: 0, ahead: 0, behind: 0 });
    mocks.invoke.mockImplementation(async (command: string, args?: unknown) => {
      if (command === "list_workspaces") return [...(await base(command, args)), tree("calm-ember-panda", "dc/calm-ember-panda", true), tree("crane", "dc/prd", false)];
      return base(command, args);
    });
    await boot([
      session("panda", "/repos/web", at(2), { branch: "dc/calm-ember-panda", worktreeName: "calm-ember-panda", cwd: "/repos/web/.worktrees/calm-ember-panda" }),
      session("crane", "/repos/web", at(1), { branch: "dc/crane", worktreeName: "crane", cwd: "/repos/web/.worktrees/crane" }),
    ]);
    mount();
    const web = screen.getByRole("group", { name: "web" });
    expect(within(web).getByRole("button", { name: "dc/prd, Talk crane" })).toBeTruthy();
    expect(within(web).queryByText("dc/calm-ember-panda")).toBeNull();
    expect(within(web).getByRole("button", { name: /^Talk panda/ })).toBeTruthy();
  });

  it("lists a project just added before it has any chat, newest first, and says it has none yet", async () => {
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args?: unknown) => {
      if (command === "list_projects") return { projects: [...projects, { path: "/repos/june", name: "june", kind: "git", lastOpened: "2026-10-21T07:00:00Z" }], lastSelected: null };
      return base(command, args);
    });
    await boot([session("a", "/repos/web", new Date(Date.UTC(2026, 9, 1)).toISOString())]);
    mount();
    expect(screen.getAllByRole("group").map((group) => group.getAttribute("aria-label")).filter((name) => name === "web" || name === "june")).toEqual(["june", "web"]);
    expect(within(screen.getByRole("group", { name: "june" })).getByText("No sessions yet")).toBeTruthy();
  });

  it("collapses and expands the project group from its header by default without opening Project Overview", async () => {
    await boot([session("a", "/repos/web", new Date(Date.UTC(2026, 9, 1)).toISOString())]);
    mount();
    const web = screen.getByRole("group", { name: "web" });
    const header = within(web).getByRole("button", { name: "web" });
    expect(header.getAttribute("aria-expanded")).toBe("true");
    await act(async () => { fireEvent.click(header); });
    expect(store.getSessions().view).not.toBe("project");
    expect(within(web).getByTestId("project-branches").getAttribute("aria-hidden")).toBe("true");
    expect(header.getAttribute("aria-expanded")).toBe("false");
    await act(async () => { fireEvent.click(header); });
    expect(within(web).getByTestId("project-branches").getAttribute("aria-hidden")).toBe("false");
    expect(header.getAttribute("aria-expanded")).toBe("true");
  });

  it("still opens the project's overview from its name when projectHeaderOpensOverview is enabled", async () => {
    await boot([session("a", "/repos/web", new Date(Date.UTC(2026, 9, 1)).toISOString())]);
    mount({ projectHeaderOpensOverview: true });
    const web = screen.getByRole("group", { name: "web" });
    await act(async () => { fireEvent.click(within(web).getByRole("button", { name: "web overview" })); });
    expect(store.getSessions().view).toBe("project");
    expect(store.getSessions().selectedProject).toBe("/repos/web");
    expect(within(web).getByRole("button", { name: "web overview" }).getAttribute("aria-current")).toBe("page");
    // Opening it left the project as it was folded.
    expect(within(web).getByRole("button", { name: "Collapse web" }).getAttribute("aria-expanded")).toBe("true");
  });

  it("removes a project from its menu after asking, archiving its conversations rather than deleting them", async () => {
    const at = (n: number) => new Date(Date.UTC(2026, 9, n)).toISOString();
    await boot([session("here", "/repos/web", at(1)), session("there", "/repos/web", at(2), { branch: "old" }), session("done", "/repos/web", at(3), { archived: true })]);
    const dialog = await import("@/lib/confirm");
    vi.mocked(dialog.confirmInApp).mockResolvedValue(true);
    mount();
    fireEvent.click(screen.getByRole("button", { name: "Project menu for web" }));
    await act(async () => { fireEvent.click(await screen.findByRole("menuitem", { name: /^Remove project…/ })); });
    expect(vi.mocked(dialog.confirmInApp).mock.calls[0][0]).toEqual({ title: "Remove web from TerminalX?", body: "Its 2 conversations are archived (View → Show archived lists them), and the folder on disk is left as it is.", action: "Remove", destructive: true });
    // Archived together, in one change, before the project goes.
    const calls = mocks.invoke.mock.calls.filter(([command]) => command === "set_sessions_archived" || command === "remove_project").map(([command, args]) => [command, args]);
    expect(calls).toEqual([["set_sessions_archived", { sessionIds: ["there", "here"], archived: true }], ["remove_project", { path: "/repos/web" }]]);
    expect(screen.queryByRole("group", { name: "web" })).toBeNull();
  });

  it("draws no agent mark on a row, even when the conversations use more than one agent", async () => {
    const at = (n: number) => new Date(Date.UTC(2026, 9, n)).toISOString();
    const codex = (entry: SessionEntry) => ({ ...entry, tabs: entry.tabs.map((tab) => ({ ...tab, harness: "codex" })) });
    // A row is its name and its age; which agent runs it is in the chat.
    await boot([session("one", chatsPath, at(1)), codex(session("two", chatsPath, at(2)))]);
    mount();
    expect(screen.getByRole("region", { name: "Chats" }).querySelectorAll("[data-agent-id]")).toHaveLength(0);
  });

  it("shows which agent a project session runs, with one icon when it uses one agent", async () => {
    const at = (n: number) => new Date(Date.UTC(2026, 9, n)).toISOString();
    const both = (entry: SessionEntry) => ({ ...entry, tabs: [...entry.tabs, { ...entry.tabs[0], id: `${entry.id}-codex`, harness: "codex" }] });
    await boot([session("solo", "/repos/web", at(2), { worktreeName: "b1", branch: "b1" }), both(session("pair", "/repos/web", at(1), { worktreeName: "b2", branch: "b2" }))]);
    mount();
    const stacks = screen.getAllByTestId("provider-icon-stack").map((stack) => stack.getAttribute("data-providers"));
    // The active agent sits on top of a stack (last): this session is open on its Claude tab.
    expect(stacks).toEqual(expect.arrayContaining(["claude", "codex,claude"]));
    expect(stacks).toHaveLength(2);
  });

  it("gathers the conversations on one branch under it, and lists all of a project's branches (no View all)", async () => {
    const at = (n: number) => new Date(Date.UTC(2026, 9, n)).toISOString();
    await boot([
      session("m1", "/repos/web", at(9)),
      session("m2", "/repos/web", at(8)),
      ...[1, 2, 3].map((n) => session(`w${n}`, "/repos/web", at(n), { worktreeName: `b${n}`, branch: `b${n}` })),
    ]);
    mount();
    const web = screen.getByRole("group", { name: "web" });
    const main = within(web).getByRole("button", { name: /^main/ });
    expect(main.textContent).toContain("2");
    expect(within(web).queryByText("Talk m1")).toBeNull();
    fireEvent.click(main);
    expect(within(web).getByText("Talk m1")).toBeTruthy();
    expect(within(web).getByText("Talk m2")).toBeTruthy();

    expect(within(web).getByRole("button", { name: "b1, Talk w1" })).toBeTruthy();
    expect(within(web).queryByRole("button", { name: "View all" })).toBeNull();
  });

  it("keeps individual sessions on the same branch selectable in the sidebar even with legacy branchSessions: tabs", async () => {
    prefs.setPrefs({ branchSessions: "tabs", tabStrip: true });
    const now = new Date().toISOString();
    await boot([session("m1", "/repos/web", now), session("m2", "/repos/web", now), session("m3", "/repos/web", now)]);
    mount();
    const web = screen.getByRole("group", { name: "web" });
    fireEvent.click(within(web).getByRole("button", { name: /^main/ }));
    expect(within(web).getAllByText(/^Talk m/)).toHaveLength(3);
    act(() => startPicking());
    fireEvent.click(within(web).getByRole("checkbox", { name: "Select Talk m2" }));
    fireEvent.click(within(web).getByRole("checkbox", { name: "Select Talk m3" }));
    expect([...selection.getPickedSessions()].sort()).toEqual(["m2", "m3"]);
    fireEvent.click(within(screen.getByTestId("sidebar-bulk-bar")).getByRole("button", { name: "Done" }));
    expect(within(web).getAllByText(/^Talk m/)).toHaveLength(3);
  });

  it("lists every session under its branch in the left sidebar even when legacy branchSessions: tabs is set", async () => {
    prefs.setPrefs({ branchSessions: "tabs" });
    const at = (n: number) => new Date(Date.UTC(2026, 9, n)).toISOString();
    await boot([session("m1", "/repos/web", at(9)), session("m2", "/repos/web", at(8), { tabs: [{ id: "m2-tab", title: "Talk m2", harness: "claude", model: "", permissionMode: "auto", status: "waiting", created: "", modified: "" }] })]);
    mount();
    const web = screen.getByRole("group", { name: "web" });
    fireEvent.click(within(web).getByRole("button", { name: /^main/ }));
    expect(within(web).getAllByText(/^Talk m/)).toHaveLength(2);
    const first = within(web).getByRole("button", { name: "Talk m1" });
    fireEvent.click(first);
    expect(first.getAttribute("aria-current")).toBe("true");
    expect(store.getSessionStore().selectedSessionId).toBe("m1");
  });

  // #721: every session on a branch stays directly reachable in the left sidebar, including empty ones.
  it("keeps empty and active sessions on the same branch individually clickable in the left sidebar", async () => {
    prefs.setPrefs({ branchSessions: "tabs" });
    const at = (n: number) => new Date(Date.UTC(2026, 9, n)).toISOString();
    await boot([session("m1", "/repos/web", at(9), { tabs: [], activeTab: null }), session("m2", "/repos/web", at(8)), session("m3", "/repos/web", at(7))]);
    mount();
    const web = screen.getByRole("group", { name: "web" });
    fireEvent.click(within(web).getByRole("button", { name: /^main/ }));
    const bare = within(web).getByRole("button", { name: /^Session m1/ });
    const second = within(web).getByRole("button", { name: "Talk m2" });
    fireEvent.click(bare);
    expect(store.getSessionStore().selectedSessionId).toBe("m1");
    expect(bare.getAttribute("aria-current")).toBe("true");
    expect(second.getAttribute("aria-current")).toBeNull();
    fireEvent.click(second);
    expect(store.getSessionStore().selectedSessionId).toBe("m2");
    expect(bare.getAttribute("aria-current")).toBeNull();
  });

  it("invites a first chat when there is none, and no project to show", async () => {
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args?: unknown) => (command === "list_projects" ? { projects: [], lastSelected: null } : base(command, args)));
    await boot([]);
    mount();
    expect(within(screen.getByTestId("conversation-list")).getByRole("button", { name: /Start a chat/ })).toBeTruthy();
  });

  it("keeps compact top destinations (New session, Overview, Cloud VMs, Automations, Plugins) with experimental Portfolio off by default, titlebar Home/Search icons, and the icon-only footer row", async () => {
    await boot([]);
    mount();
    const destinations = screen.getByRole("toolbar", { name: "Destinations" });
    const ownText = (button: HTMLElement) =>
      button.querySelector("[data-destination-label]")?.textContent ??
      [...button.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE).map((node) => node.textContent).join("");
    expect(within(destinations).getAllByRole("button").map(ownText)).toEqual(["New session", "New team", "Overview", "Cloud VMs", "Automations", "Plugins", "Issues"]);
    expect(within(destinations).getAllByRole("button").map((button) => !!button.querySelector("kbd"))).toEqual([false, false, false, false, false, false, false]);
    expect(within(screen.getByTestId("sidebar-titlebar")).getByRole("button", { name: "Home" })).toBeTruthy();
    expect(within(screen.getByTestId("sidebar-titlebar")).getByRole("button", { name: "Search" })).toBeTruthy();
    expect(screen.getByTestId("list-heading").textContent).toContain("Projects");
    const footer = screen.getByTestId("sidebar-footer");
    // Icons with no visible text label, every one named for assistive tech.
    expect(within(footer).queryByTestId("sidebar-footer-settings-kbd")).toBeNull();
    expect(within(footer).getAllByRole("button").map((button) => button.textContent)).toEqual([""]);
    expect([...footer.children].filter((child) => !(child as HTMLElement).hidden).map((child) => child.textContent).join("")).toBe("");
    expect(within(footer).getAllByRole("button").map((button) => button.getAttribute("aria-label"))).toEqual(["Settings"]);
    // Usage is the status bar's.
    expect(within(footer).queryByTestId("sidebar-footer-usage")).toBeNull();
    expect(screen.queryByTestId("sidebar-account-row")).toBeNull();
    expect(within(footer).getByTestId("sidebar-account-compact")).toBeTruthy();
    expect(screen.queryByTestId("bots-sidebar-section")).toBeNull();
    expect(destinations.compareDocumentPosition(screen.getByTestId("conversation-list")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("can restore hidden Overview and Issues destinations when explicitly enabled", async () => {
    await boot([]);
    mount({ showOverview: true, showIssues: true });
    const destinations = screen.getByRole("toolbar", { name: "Destinations" });
    const ownText = (button: HTMLElement) =>
      button.querySelector("[data-destination-label]")?.textContent ??
      [...button.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE).map((node) => node.textContent).join("");
    expect(within(destinations).getAllByRole("button").map(ownText)).toEqual(["New session", "New team", "Overview", "Cloud VMs", "Automations", "Plugins", "Issues"]);
  });

  it("hides swarm and run worker sessions from the top-level sidebar list while keeping them in the session store", async () => {
    const at = (n: number) => new Date(Date.UTC(2026, 9, n)).toISOString();
    await boot([
      session("lead", "/repos/web", at(5), { branch: "main" }),
      session("worker-run", "/repos/web", at(4), { branch: "feat/worker-run", runWorker: true }),
      session("worker-branch", "/repos/web", at(3), { branch: "swarm/12345678/worker-1", cwd: "/repos/web/.terminalx/swarms/s1/worktrees/worker-1" }),
      session("worker-handle", "/repos/web", at(2), {
        branch: "feat/child",
        parent: { sessionId: "lead" },
        tabs: [{ id: "wh-tab", title: "@verifier", harness: "claude", model: "sonnet", permissionMode: "auto", status: "in_progress", created: at(2), modified: at(2) }],
      }),
    ]);
    mount();
    const titles = [...document.querySelectorAll("[data-row-title]")].map((node) => node.textContent);
    expect(titles).toEqual(["Talk lead"]);
    // All four sessions remain intact in the store so the Swarm panel can inspect them.
    expect(store.getSessionStore().sessions.map((entry) => entry.id)).toEqual(["lead", "worker-run", "worker-branch", "worker-handle"]);
  });
});

describe("renaming from the sidebar", () => {
  const at = (n: number) => new Date(Date.UTC(2026, 9, n)).toISOString();
  const tree = (name: string, branch: string, placeholder = false) => ({ path: `/repos/web/.worktrees/${name}`, name, branch, head: "abc1234", isMain: false, managed: true, placeholder, uncommitted: 0, additions: 0, deletions: 0, unpushed: 0, ahead: 0, behind: 0 });
  const withTrees = (labels?: Record<string, string>) => {
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args?: unknown) => {
      if (command === "list_projects") return { projects: [{ ...projects[0], branchLabels: labels }], lastSelected: null };
      if (command === "list_workspaces") return [...(await base(command, args)), tree("calm-ember-panda", "dc/calm-ember-panda", true), tree("crane", "dc/crane")];
      if (command === "rename_branch") return { branch: "Pricing-research", project: { ...projects[0], branchLabels: { "Pricing-research": "Pricing research" } }, sessions: [] };
      if (command === "update_project") return { ...projects[0] };
      return base(command, args);
    });
  };
  const bootTwo = () =>
    boot([
      session("panda", "/repos/web", at(2), { branch: "dc/calm-ember-panda", worktreeName: "calm-ember-panda", cwd: "/repos/web/.worktrees/calm-ember-panda" }),
      session("crane", "/repos/web", at(1), { branch: "dc/crane", worktreeName: "crane", cwd: "/repos/web/.worktrees/crane" }),
    ]);

  it("explains a rename on a detached HEAD, and makes a branch at its commit from the toast (PRO-295)", async () => {
    const { Toasts } = await import("@/components/ui/Toasts");
    const { dismissError, getErrorToasts } = await import("@/lib/errorToasts");
    const base = mocks.invoke.getMockImplementation()!;
    let branched: string | null = null;
    mocks.invoke.mockImplementation(async (command: string, args?: unknown) => {
      if (command === "list_workspaces") return [...(await base(command, args)), { ...tree("crane", "", false), branch: branched, head: "3f2a91c8d0e1f2a3b4c5d6e7f8091a2b3c4d5e6f", placeholder: false }];
      if (command === "git_branch_here") { branched = "dc/talk-crane"; return branched; }
      return base(command, args);
    });
    await boot([session("crane", "/repos/web", at(1), { branch: "dc/crane", worktreeName: "crane", cwd: "/repos/web/.worktrees/crane" })]);
    render(<Toasts />);
    mount();
    try {
      fireEvent.contextMenu(screen.getByRole("button", { name: "detached at 3f2a91c, Talk crane" }));
      await screen.findByRole("menu");
      fireEvent.click(await screen.findByRole("menuitem", { name: "Rename branch…" }));
      // No dialog for a branch that is not there: the toast says why, and what to do.
      expect(screen.queryByRole("textbox", { name: "Name" })).toBeNull();
      const toast = await screen.findByRole("alert");
      expect(within(toast).getByText("Check out a branch before renaming")).toBeTruthy();
      expect(toast.textContent).toContain("This worktree is on a detached HEAD at 3f2a91c, so there's no branch to rename.");
      expect(toast.getAttribute("data-tone")).toBe("warning");
      expect(within(toast).getAllByRole("button").map((button) => button.textContent)).toEqual(["Create a branch here", ""]);

      await act(async () => fireEvent.click(within(toast).getByRole("button", { name: "Create a branch here" })));
      expect(mocks.invoke).toHaveBeenCalledWith("git_branch_here", { projectPath: "/repos/web", cwd: "/repos/web/.worktrees/crane", name: "Talk crane" });
      await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
      // The worktree is on the new branch now, which is what the session header names.
      expect(store.getSessionStore().workspaces["/repos/web"].find((entry) => entry.name === "crane")?.branch).toBe("dc/talk-crane");
      expect(screen.queryByRole("button", { name: /detached at/ })).toBeNull();
      expect(screen.getByRole("button", { name: "dc/talk-crane, Talk crane" })).toBeTruthy();
    } finally {
      for (const toast of getErrorToasts()) dismissError(toast.id);
    }
  });

  it("keeps the toast and says so when the branch can't be made", async () => {
    const { Toasts } = await import("@/components/ui/Toasts");
    const { dismissError, getErrorToasts } = await import("@/lib/errorToasts");
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args?: unknown) => {
      if (command === "list_workspaces") return [...(await base(command, args)), { ...tree("crane", ""), branch: null, head: "3f2a91c8d0" }];
      if (command === "git_branch_here") throw "Repository configuration needs trust.";
      return base(command, args);
    });
    await boot([session("crane", "/repos/web", at(1), { branch: "dc/crane", worktreeName: "crane", cwd: "/repos/web/.worktrees/crane" })]);
    render(<Toasts />);
    mount();
    try {
      fireEvent.contextMenu(screen.getByRole("button", { name: "detached at 3f2a91c, Talk crane" }));
      await screen.findByRole("menu");
      fireEvent.click(await screen.findByRole("menuitem", { name: "Rename branch…" }));
      await act(async () => fireEvent.click(within(await screen.findByRole("alert")).getByRole("button", { name: "Create a branch here" })));
      const alerts = await screen.findAllByRole("alert");
      expect(alerts.map((alert) => alert.textContent)).toEqual([
        expect.stringContaining("Check out a branch before renaming"),
        expect.stringContaining("Couldn't create a branch at 3f2a91cRepository configuration needs trust."),
      ]);
    } finally {
      for (const toast of getErrorToasts()) dismissError(toast.id);
    }
  });

  // Two worktrees detached at one commit read the same, but are two checkouts: each row stands for one (PRO-367).
  const sameCommit = (names: string[]) => {
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args?: unknown) => {
      if (command === "list_workspaces") return [...(await base(command, args)), ...names.map((name) => ({ ...tree(name, ""), branch: null, head: "3f2a91c8d0e1f2a3b4c5d6e7f8091a2b3c4d5e6f" }))];
      if (command === "git_branch_here") return "dc/new";
      return base(command, args);
    });
  };
  const createBranchFrom = async (row: HTMLElement) => {
    fireEvent.contextMenu(row);
    const menu = await screen.findByRole("menu");
    const direct = within(menu).queryByRole("menuitem", { name: "Rename branch…" });
    if (direct) {
      fireEvent.click(direct);
    } else {
      fireEvent.click(await screen.findByRole("menuitem", { name: "Rename branch…" }));
    }
    await act(async () => fireEvent.click(within(await screen.findByRole("alert")).getByRole("button", { name: "Create a branch here" })));
  };

  it("gives each checkout detached at the same commit its own row, and branches the one chosen (PRO-367)", async () => {
    const { Toasts } = await import("@/components/ui/Toasts");
    const { dismissError, getErrorToasts } = await import("@/lib/errorToasts");
    sameCommit(["panda", "crane"]);
    await boot([
      session("panda", "/repos/web", at(2), { branch: "dc/panda", worktreeName: "panda", cwd: "/repos/web/.worktrees/panda" }),
      session("crane", "/repos/web", at(1), { branch: "dc/crane", worktreeName: "crane", cwd: "/repos/web/.worktrees/crane" }),
    ]);
    // The newer one is open: it must not stand in for the row the person right-clicks.
    act(() => store.selectSession("panda"));
    render(<Toasts />);
    mount();
    try {
      const web = screen.getByRole("group", { name: "web" });
      expect(within(web).getAllByRole("button", { name: /^detached at/ }).map((row) => row.getAttribute("aria-label"))).toEqual(["detached at 3f2a91c, Talk panda", "detached at 3f2a91c, Talk crane"]);
      await createBranchFrom(screen.getByRole("button", { name: "detached at 3f2a91c, Talk crane" }));
      expect(mocks.invoke).toHaveBeenCalledWith("git_branch_here", { projectPath: "/repos/web", cwd: "/repos/web/.worktrees/crane", name: "Talk crane" });
      expect(mocks.invoke).not.toHaveBeenCalledWith("git_branch_here", expect.objectContaining({ cwd: "/repos/web/.worktrees/panda" }));
    } finally {
      for (const toast of getErrorToasts()) dismissError(toast.id);
    }
  });

  it("keeps Rename… on a detached row while a session in it is live, its newest gone with its worktree (PRO-367)", async () => {
    const { Toasts } = await import("@/components/ui/Toasts");
    const { dismissError, getErrorToasts } = await import("@/lib/errorToasts");
    sameCommit(["crane"]);
    await boot([
      session("panda", "/repos/web", at(3), { branch: "dc/panda", worktreeName: "panda", cwd: "/repos/web/.worktrees/panda", worktreeRemoved: true, removedWorkspace: { path: "/repos/web/.worktrees/panda", branch: null } } as Partial<SessionEntry>),
      session("crane-2", "/repos/web", at(2), { title: "Talk heron", branch: "dc/crane", worktreeName: "crane", cwd: "/repos/web/.worktrees/crane" }),
      session("crane", "/repos/web", at(1), { branch: "dc/crane", worktreeName: "crane", cwd: "/repos/web/.worktrees/crane" }),
    ]);
    render(<Toasts />);
    mount();
    try {
      // Both of crane's sessions share its row (its count says 2); the removed worktree's conversation is kept apart.
      const rows = screen.getAllByRole("button", { name: /^detached at 3f2a91c/ });
      expect(rows.map((row) => row.textContent)).toEqual(["detached at 3f2a91c2"]);
      await createBranchFrom(rows[0]);
      expect(mocks.invoke).toHaveBeenCalledWith("git_branch_here", expect.objectContaining({ projectPath: "/repos/web", cwd: "/repos/web/.worktrees/crane" }));
    } finally {
      for (const toast of getErrorToasts()) dismissError(toast.id);
    }
  });

  it("offers what can be done with a session in three groups on a right-click", async () => {
    withTrees();
    await bootTwo();
    mount();
    fireEvent.contextMenu(screen.getByRole("button", { name: "dc/crane, Talk crane" }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent?.trim())).toEqual([
      "Rename",
      expect.stringMatching(/^Pin$/),
      "Mark as unread",
      "Set aside",
      expect.stringMatching(/^New session on/),
      "Fork into a new session",
      "Share…",
      "Move to section",
      "Open",
      "Copy",
      "Issue and pull request",
      "Rename branch…",
      expect.stringMatching(/^Remove workspace…/),
      expect.stringMatching(/^Archive/),
      "Delete…",
    ]);
  });

  it("renames a branch's row by its label, never showing its worktree, and its git branch only when asked", async () => {
    withTrees();
    await bootTwo();
    mount();
    fireEvent.contextMenu(screen.getByRole("button", { name: "dc/crane, Talk crane" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Rename branch…" }));
    const name = (await screen.findByRole("textbox", { name: "Name" })) as HTMLInputElement;
    expect(name.value).toBe("dc/crane");
    fireEvent.change(name, { target: { value: "Pricing research" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Also rename branch" }));
    expect(screen.getByText("dc/crane → Pricing-research")).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Rename" })));
    expect(mocks.invoke).toHaveBeenCalledWith("rename_branch", { projectPath: "/repos/web", from: "dc/crane", to: "Pricing-research" });
    expect(mocks.invoke).toHaveBeenCalledWith("update_project", { path: "/repos/web", patch: { branchLabel: { branch: "Pricing-research", label: "Pricing research" } } });
  });

  it("shows a branch's label in place of its name, and only relabels it when the branch is left alone", async () => {
    withTrees({ "dc/crane": "Payments" });
    await bootTwo();
    mount();
    const row = screen.getByRole("button", { name: "Payments, Talk crane" });
    fireEvent.contextMenu(row);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Rename branch…" }));
    const name = (await screen.findByRole("textbox", { name: "Name" })) as HTMLInputElement;
    expect(name.value).toBe("Payments");
    fireEvent.change(name, { target: { value: "Billing" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Rename" })));
    expect(mocks.invoke.mock.calls.some(([command]) => command === "rename_branch")).toBe(false);
    expect(mocks.invoke).toHaveBeenCalledWith("update_project", { path: "/repos/web", patch: { branchLabel: { branch: "dc/crane", label: "Billing" } } });
  });

  it.each(["double-click", "context menu", "dropdown"])("renames the displayed session on a named branch via %s without changing Git", async (entry) => {
    withTrees({ "dc/crane": "Payments" });
    await bootTwo();
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args?: unknown) => {
      if (command === "rename_session" || command === "rename_tab") {
        const { sessionId, tabId, title } = args as { sessionId: string; tabId?: string; title: string };
        sessions = sessions.map((s) => s.id !== sessionId ? s : command === "rename_session"
          ? { ...s, title }
          : { ...s, tabs: s.tabs.map((tab) => tab.id === tabId ? { ...tab, title } : tab) });
        return;
      }
      return base(command, args);
    });
    const { SessionDialogs } = await import("@/components/session/SessionDialogs");
    const { closeRenameSession } = await import("@/lib/dialogs");
    act(() => closeRenameSession());
    render(<SessionDialogs />);
    mount();
    const row = screen.getByRole("button", { name: "Payments, Talk crane" });
    expect(row.querySelector("[data-row-title]")?.textContent).toBe("Talk crane");
    if (entry === "double-click") fireEvent.doubleClick(row);
    else {
      if (entry === "context menu") fireEvent.contextMenu(row);
      else fireEvent.keyDown(screen.getByRole("button", { name: "Menu for Talk crane" }), { key: "ArrowDown" });
      fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Rename" }));
    }
    const input = await screen.findByRole("textbox", { name: "Session title" });
    expect((input as HTMLInputElement).value).toBe("Talk crane");
    expect(screen.queryByRole("checkbox", { name: "Also rename branch" })).toBeNull();
    fireEvent.change(input, { target: { value: "Investigate billing" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Rename" })));
    expect(mocks.invoke).toHaveBeenCalledWith("rename_session", { sessionId: "crane", title: "Investigate billing" });
    // Reload persisted titles, as native session-change events do in the app.
    await act(async () => store.refreshEverything());
    expect(screen.getByRole("button", { name: "Payments, Investigate billing" }).querySelector("[data-row-title]")?.textContent).toBe("Investigate billing");
    expect(store.getSessionStore().sessions.find((s) => s.id === "crane")?.branch).toBe("dc/crane");
    expect(store.getSessionStore().workspaces["/repos/web"].find((w) => w.name === "crane")?.branch).toBe("dc/crane");
    expect(mocks.invoke.mock.calls.some(([command]) => ["rename_branch", "update_project", "git_branch_here"].includes(command))).toBe(false);
  });

  it("renames a conversation by its title where the row shows its title", async () => {
    withTrees();
    await bootTwo();
    const { useDialogs } = await import("@/lib/dialogs");
    let opened: string | null = null;
    const Probe = () => {
      opened = useDialogs().renameSession;
      return null;
    };
    render(<Probe />);
    mount();
    fireEvent.doubleClick(screen.getByRole("button", { name: /^Talk panda/ }));
    expect(opened).toBe("panda");
  });
});

describe("ordering conversations", () => {
  it("puts pinned ones first, then the newest, and keeps the open one even when archived", () => {
    const at = (n: number) => new Date(Date.UTC(2026, 9, n)).toISOString();
    const ordered = orderConversations([
      session("old", chatsPath, at(1)),
      session("new", "/a", at(5)),
      session("pin", "/b", at(2), { pinned: true }),
      session("arch", chatsPath, at(6), { archived: true }),
      session("open", chatsPath, at(3), { archived: true }),
    ], "open");
    expect(ordered.map((entry) => entry.id)).toEqual(["pin", "new", "open", "old"]);
  });
});

it("orders by messages through background updates, metadata edits, persistence, pins and filters", () => {
  const at = (n: number) => new Date(Date.UTC(2026, 9, n)).toISOString();
  const oldest = session("old", chatsPath, at(1));
  const middle = session("middle", chatsPath, at(2));
  const newest = session("new", chatsPath, at(3));
  const list = [oldest, middle, newest];
  const ids = (entries = list) => orderConversations(entries, null).map((entry) => entry.id);
  expect(ids()).toEqual(["new", "middle", "old"]);
  oldest.lastMessageAt = at(4); // user sends in the oldest conversation
  expect(ids()).toEqual(["old", "new", "middle"]);
  middle.lastMessageAt = at(5); // background assistant reply
  expect(ids()).toEqual(["middle", "old", "new"]);
  newest.modified = at(9);
  newest.title = "Renamed";
  newest.activeTab = newest.tabs[0].id;
  newest.tabs[0].model = "synthetic-model";
  expect(ids()).toEqual(["middle", "old", "new"]);
  expect(ids(JSON.parse(JSON.stringify(list)))).toEqual(ids());
  newest.pinned = true;
  expect(ids()).toEqual(["new", "middle", "old"]);
  expect(ids(list.filter((entry) => entry.id !== "middle"))).toEqual(["new", "old"]);
  oldest.lastMessageAt = at(5);
  expect(ids()).toEqual(["new", "middle", "old"]);
  expect(ids([...list].reverse())).toEqual(ids());
});

it("offers checkout cleanup separately from conversation deletion in the active sidebar", async () => {
  await boot([session("cleanup", "/repos/web", new Date().toISOString(), { cwd: "/repos/web/.raccoon/worktrees/cleanup", worktreeName: "cleanup" })]);
  mount();
  fireEvent.click(screen.getByRole("button", { name: "Menu for Talk cleanup" }));
  expect(await screen.findByRole("menuitem", { name: "Delete…" })).toBeTruthy();
  const item = await screen.findByRole("menuitem", { name: /^Remove workspace…/ });
  fireEvent.click(item);
  const dialogs = await import("@/lib/dialogs");
  const Probe = () => <div data-testid="cleanup-request">{JSON.stringify(dialogs.useDialogs().workspaceRemove)}</div>;
  render(<Probe />);
  expect(JSON.parse(screen.getByTestId("cleanup-request").textContent!)).toMatchObject({ mode: "settle", sessionId: "cleanup", path: "/repos/web/.raccoon/worktrees/cleanup" });
  act(() => dialogs.closeWorkspaceRemove());
});


it("hides removed-workspace conversations from the project sidebar while keeping live checkouts on the same branch", async () => {
  prefs.setPrefs({ branchSessions: "tabs" });
  await boot([
    session("old", "/repos/web", new Date().toISOString(), { branch: "main", worktreeRemoved: true, removedWorkspace: { name: "old", path: "/repos/web/.raccoon/worktrees/old", branch: "topic" } }),
    session("live", "/repos/web", new Date().toISOString(), { branch: "topic", worktreeName: "live", cwd: "/repos/web/.raccoon/worktrees/live" }),
  ]);
  mount();
  expect(screen.queryByRole("button", { name: /Removed workspaces/ })).toBeNull();
  expect(screen.queryByRole("button", { name: "topic (workspace removed), Talk old" })).toBeNull();
  expect(screen.getByRole("button", { name: "topic, Talk live" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: /main.*Talk old/ })).toBeNull();
});

it("offers Restore workspace for a removed conversation in the list sidebar", async () => {
  prefs.setPrefs({ sidebarLayout: "list" });
  await boot([session("restore", "/repos/web", new Date().toISOString(), {
    worktreeRemoved: true, removedWorkspace: { name: "old", path: "/repos/web/.raccoon/worktrees/old", branch: "topic" },
  })]);
  mount();
  fireEvent.click(screen.getByRole("button", { name: "Removed workspaces (1)" }));
  fireEvent.click(screen.getByRole("button", { name: "Menu for Talk restore" }));
  await screen.findByRole("menu");
  fireEvent.click(await screen.findByRole("menuitem", { name: "Restore workspace…" }));
  const dialogs = await import("@/lib/dialogs");
  const Probe = () => <div data-testid="restore-request">{dialogs.useDialogs().workspaceRestore}</div>;
  render(<Probe />);
  expect(screen.getByTestId("restore-request").textContent).toBe("restore");
  act(dialogs.closeWorkspaceRestore);
});

it("hides the Removed workspaces fold from projects even when multiple workspaces were removed", async () => {
  const at = (n: number) => new Date(Date.UTC(2026, 9, n)).toISOString();
  const gone = (name: string) => ({ branch: "main", worktreeRemoved: true, removedWorkspace: { name, path: `/repos/web/.raccoon/worktrees/${name}`, branch: name } });
  await boot([
    session("live", "/repos/web", at(3), { branch: "feature", worktreeName: "feature", cwd: "/repos/web/.raccoon/worktrees/feature" }),
    session("review", "/repos/web", at(2), gone("review-590")),
    session("other", "/repos/web", at(1), gone("other")),
  ]);
  mount();
  expect(screen.queryByTestId("removed-workspaces")).toBeNull();
  expect(screen.queryByRole("button", { name: /Removed workspaces/ })).toBeNull();
  expect(screen.getByRole("button", { name: "feature, Talk live" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Talk review/ })).toBeNull();
  // Not counted among the few a project shows before "View all".
  expect(screen.queryByRole("button", { name: "View all" })).toBeNull();
});

it("shows empty project placeholder when a project has only removed-workspace conversations", async () => {
  const removed = { branch: "main", worktreeRemoved: true, removedWorkspace: { name: "old", path: "/repos/web/.raccoon/worktrees/old", branch: "topic" } };
  await boot([
    session("old1", "/repos/web", new Date().toISOString(), removed),
    session("old2", "/repos/web", new Date().toISOString(), removed),
  ]);
  mount();
  expect(screen.queryByRole("button", { name: /Removed workspaces/ })).toBeNull();
  expect(screen.getByText("No sessions yet")).toBeTruthy();
});

describe("the archive (#718)", () => {
  beforeEach(() => {
    store.setShowArchived(false);
    selection.clearPicked();
  });
  const at = (n: number) => new Date(Date.UTC(2026, 9, n)).toISOString();
  const showArchived = () => {
    fireEvent.click(screen.getByRole("button", { name: /^View/ }));
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Archived only" }));
  };
  const archiveCalls = () => mocks.invoke.mock.calls.filter(([command]) => command === "set_sessions_archived").map(([, args]) => args);

  it("lists archived conversations grouped by project in the dedicated Archived sub-view with search, Unarchive, and Delete", async () => {
    await boot([
      session("here", "/repos/web", at(5)),
      session("old-web", "/repos/web", at(2), { archived: true, autoArchived: true, branch: "dev" }),
      session("chat", chatsPath, at(4)),
      session("old-chat", chatsPath, at(1), { archived: true }),
      // Its project was taken out of TerminalX, which archived it.
      session("left", "/repos/removed", at(3), { archived: true }),
    ]);
    mount();
    expect(screen.queryByTestId("sidebar-archived-view")).toBeNull();
    expect(screen.queryByRole("button", { name: /^Talk old-/ })).toBeNull();
    expect(screen.queryByRole("group", { name: "removed" })).toBeNull();
    expect(within(screen.getByTestId("sidebar-archived-entry")).getByTestId("sidebar-archived-count").textContent).toBe("3");

    showArchived();
    const archivedView = screen.getByTestId("sidebar-archived-view");
    // Archived sub-view stays focused on archived conversations — no leaked ViewMenu, Machines, or Cloud orgs.
    expect(within(archivedView).queryByRole("button", { name: /^View/ })).toBeNull();
    expect(within(archivedView).queryByTestId("machines-section")).toBeNull();
    expect(within(archivedView).queryByTestId("cloud-org-list")).toBeNull();
    expect(within(archivedView).getByText("Archived (3)")).toBeTruthy();
    // Active sessions are hidden while inside the dedicated Archived sub-view.
    expect(screen.queryByRole("button", { name: "main, Talk here" })).toBeNull();
    const web = within(archivedView).getByRole("group", { name: "web" });
    expect(within(web).getByRole("button", { name: /^Talk old-web/ }).closest("[data-row-place]")?.getAttribute("data-row-place")).toContain("dev");
    expect(within(web).getByRole("button", { name: "Delete Talk old-web" })).toBeTruthy();
    const chats = within(archivedView).getByRole("region", { name: "Chats" });
    expect(within(chats).getByRole("button", { name: /^Talk old-chat/ })).toBeTruthy();
    const removed = within(archivedView).getByRole("group", { name: "removed" });
    expect(within(removed).getByRole("button", { name: /^Talk left/ })).toBeTruthy();

    // Search filters archived sessions immediately.
    const searchInput = screen.getByTestId("sidebar-archived-search");
    fireEvent.change(searchInput, { target: { value: "old-web" } });
    expect(within(archivedView).getByRole("button", { name: /^Talk old-web/ })).toBeTruthy();
    expect(within(archivedView).queryByRole("button", { name: /^Talk old-chat/ })).toBeNull();
    fireEvent.change(searchInput, { target: { value: "" } });

    await act(async () => { fireEvent.click(within(web).getByRole("button", { name: "Unarchive Talk old-web" })); });
    expect(mocks.invoke.mock.calls.filter(([command]) => command === "set_session_archived").map(([, args]) => args)).toEqual([{ sessionId: "old-web", archived: false }]);
    expect(within(archivedView).getByText("Archived (2)")).toBeTruthy();

    // Return to active view via Back button; unarchived session is back under web.
    fireEvent.click(screen.getByTestId("sidebar-archived-back"));
    expect(screen.queryByTestId("sidebar-archived-view")).toBeNull();
    expect(within(screen.getByRole("group", { name: "web" })).getByRole("button", { name: "dev, Talk old-web" })).toBeTruthy();
    expect(screen.queryByRole("group", { name: "removed" })).toBeNull();
  });

  it("keeps an opened archived conversation visible when archive is hidden, and marks it selected inside the Archived sub-view", async () => {
    await boot([session("here", "/repos/web", at(5)), session("old", "/repos/web", at(2), { archived: true, branch: "dev" })]);
    mount();
    // Opened from the palette, with the archive hidden: it shows in the list, marked.
    act(() => store.selectSession("old"));
    expect(within(screen.getByRole("group", { name: "web" })).getByRole("button", { name: "dev, Talk old" }).textContent).toContain("archived");

    showArchived();
    const archivedView = screen.getByTestId("sidebar-archived-view");
    expect(within(archivedView).getByRole("button", { name: /^Talk old/ }).getAttribute("aria-current")).toBe("true");
  });

  it("picks several rows and archives, brings back or deletes them together", async () => {
    await boot([session("a", chatsPath, at(5)), session("b", chatsPath, at(4)), session("c", chatsPath, at(3)), session("d", chatsPath, at(2))]);
    const dialog = await import("@/lib/confirm");
    vi.mocked(dialog.confirmInApp).mockReset().mockResolvedValue(true);
    mount();
    const row = (id: string) => {
      const found = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => new RegExp(`^Talk ${id}`).test(b.getAttribute("aria-label") ?? b.textContent ?? ""));
      if (!found) throw new Error(`Row button not found: Talk ${id}`);
      return found;
    };
    expect(screen.queryByTestId("sidebar-bulk-bar")).toBeNull();

    // ⌘-click picks without opening; once picking, a plain click picks too.
    act(() => { fireEvent.click(row("a"), { metaKey: true }); });
    expect(screen.getByRole("toolbar", { name: "1 conversation selected" })).toBeTruthy();
    act(() => { fireEvent.click(row("c")); });
    expect(store.getSessions().selectedSessionId).toBeNull();
    expect(row("a").getAttribute("aria-pressed")).toBe("true");
    expect(row("b").getAttribute("aria-pressed")).toBe("false");
    const bar = screen.getByRole("toolbar", { name: "2 conversations selected" });
    expect(within(bar).getByRole("button", { name: /Restore/ }).hasAttribute("disabled")).toBe(true);

    await act(async () => { fireEvent.click(within(bar).getByRole("button", { name: /^Archive/ })); });
    expect(archiveCalls()).toEqual([{ sessionIds: ["a", "c"], archived: true }]);
    expect(screen.queryByTestId("sidebar-bulk-bar")).toBeNull();
    expect(screen.queryByRole("button", { name: /^Talk a/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Talk c/ })).toBeNull();

    // Shift-click picks every row drawn between, here in the dedicated Archived sub-view.
    showArchived();
    act(() => { fireEvent.click(row("a"), { metaKey: true }); });
    act(() => { fireEvent.click(row("c"), { shiftKey: true }); });
    const archivedBar = screen.getByRole("toolbar", { name: "2 conversations selected" });
    expect(within(archivedBar).getByRole("button", { name: /^Archive/ }).hasAttribute("disabled")).toBe(true);
    await act(async () => { fireEvent.click(within(archivedBar).getByRole("button", { name: /Restore/ })); });
    expect(archiveCalls().at(-1)).toEqual({ sessionIds: ["a", "c"], archived: false });

    // Unarchiving the last archived sessions automatically returns to the active view.
    expect(screen.queryByTestId("sidebar-archived-view")).toBeNull();
    // Pick a range of live rows, then Escape lets go of them.
    act(() => { fireEvent.click(row("a"), { ctrlKey: true }); });
    act(() => { fireEvent.click(row("c"), { shiftKey: true }); });
    expect(screen.getByRole("toolbar", { name: "3 conversations selected" })).toBeTruthy();
    act(() => { fireEvent.keyDown(window, { key: "Escape" }); });
    expect(screen.queryByTestId("sidebar-bulk-bar")).toBeNull();

    // Delete asks once, for all of them.
    act(() => { fireEvent.click(row("b"), { metaKey: true }); });
    act(() => { fireEvent.click(row("d")); });
    await act(async () => { fireEvent.click(within(screen.getByRole("toolbar", { name: "2 conversations selected" })).getByRole("button", { name: /Delete/ })); });
    expect(vi.mocked(dialog.confirmInApp)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(dialog.confirmInApp).mock.calls[0][0]).toMatchObject({ title: "Delete 2 sessions?", body: expect.stringMatching(/^Their transcripts and attachments are removed\./), destructive: true });
    expect(mocks.invoke.mock.calls.filter(([command]) => command === "delete_session").map(([, args]) => args)).toEqual([{ sessionId: "b" }, { sessionId: "d" }]);
    expect(screen.queryByTestId("sidebar-bulk-bar")).toBeNull();
  });

  it("leaves the rows picked when the delete is cancelled", async () => {
    await boot([session("a", chatsPath, at(5)), session("b", chatsPath, at(4))]);
    const dialog = await import("@/lib/confirm");
    vi.mocked(dialog.confirmInApp).mockReset().mockResolvedValue(false);
    mount();
    act(() => { fireEvent.click(screen.getByRole("button", { name: /^Talk a/ }), { metaKey: true }); });
    act(() => { fireEvent.click(screen.getByRole("button", { name: /^Talk b/ }), { metaKey: true }); });
    await act(async () => { fireEvent.click(within(screen.getByRole("toolbar", { name: "2 conversations selected" })).getByRole("button", { name: /Delete/ })); });
    expect(mocks.invoke.mock.calls.some(([command]) => command === "delete_session")).toBe(false);
    expect(screen.getByRole("toolbar", { name: "2 conversations selected" })).toBeTruthy();
  });

  it("lets go of a picked conversation once it is gone, so a plain click opens a row again", async () => {
    await boot([session("a", chatsPath, at(5)), session("b", chatsPath, at(4))]);
    mount();
    act(() => { fireEvent.click(screen.getByRole("button", { name: /^Talk a/ }), { metaKey: true }); });
    expect(screen.getByRole("toolbar", { name: "1 conversation selected" })).toBeTruthy();

    // Deleted from elsewhere: its own menu, the CLI, retention or another window.
    act(() => store.removeSessions(["a"]));
    expect(screen.queryByTestId("sidebar-bulk-bar")).toBeNull();
    expect(selection.getPickedSessions()).toEqual([]);
    const row = screen.getByRole("button", { name: /^Talk b/ });
    expect(row.getAttribute("aria-pressed")).toBeNull();
    act(() => { fireEvent.click(row); });
    expect(store.getSessions().selectedSessionId).toBe("b");
    expect(selection.getPickedSessions()).toEqual([]);
  });

  it("handles Escape to clear search or return to active, refined empty search with Clear search, and auto-returns on last unarchive or delete", async () => {
    await boot([
      session("here", "/repos/web", at(5)),
      session("old-web", "/repos/web", at(2), { archived: true, branch: "dev" }),
      session("old-chat", chatsPath, at(1), { archived: true }),
    ]);
    const dialog = await import("@/lib/confirm");
    vi.mocked(dialog.confirmInApp).mockReset().mockResolvedValue(true);
    mount();

    fireEvent.click(screen.getByTestId("sidebar-archived-entry"));
    const archivedView = screen.getByTestId("sidebar-archived-view");
    const searchInput = screen.getByTestId("sidebar-archived-search") as HTMLInputElement;

    // Refined empty search state shows the query and a 1-click Clear search button.
    fireEvent.change(searchInput, { target: { value: "no-such-thread" } });
    const emptyMatches = screen.getByTestId("sidebar-archived-no-matches");
    expect(emptyMatches.textContent).toContain("No archived sessions matching “no-such-thread”.");
    fireEvent.click(within(emptyMatches).getByRole("button", { name: "Clear search" }));
    expect(searchInput.value).toBe("");
    expect(within(archivedView).getByRole("button", { name: /^Talk old-web/ })).toBeTruthy();

    // First Escape clears a non-empty search query; second Escape from an archived row exits to Active.
    fireEvent.change(searchInput, { target: { value: "old-web" } });
    fireEvent.keyDown(searchInput, { key: "Escape" });
    expect(searchInput.value).toBe("");
    expect(screen.getByTestId("sidebar-archived-view")).toBeTruthy();

    const archivedRowBtn = within(archivedView).getByRole("button", { name: /^Talk old-web/ });
    fireEvent.keyDown(archivedRowBtn, { key: "Escape" });
    expect(screen.queryByTestId("sidebar-archived-view")).toBeNull();

    // Bulk selection takes precedence on Escape before exiting Archived sub-view.
    fireEvent.click(screen.getByTestId("sidebar-archived-entry"));
    const reopened = screen.getByTestId("sidebar-archived-view");
    const rowWeb = within(reopened).getByRole("button", { name: /^Talk old-web/ });
    act(() => { fireEvent.click(rowWeb, { metaKey: true }); });
    expect(screen.getByRole("toolbar", { name: "1 conversation selected" })).toBeTruthy();
    fireEvent.keyDown(rowWeb, { key: "Escape" });
    expect(screen.queryByTestId("sidebar-bulk-bar")).toBeNull();
    expect(screen.getByTestId("sidebar-archived-view")).toBeTruthy();

    // Unarchiving one keeps Archived open (1 left); deleting the last archived session auto-returns to Active.
    await act(async () => { fireEvent.click(within(reopened).getByRole("button", { name: "Unarchive Talk old-web" })); });
    expect(within(screen.getByTestId("sidebar-archived-view")).getByText("Archived (1)")).toBeTruthy();

    await act(async () => { fireEvent.click(within(screen.getByTestId("sidebar-archived-view")).getByRole("button", { name: "Delete Talk old-chat" })); });
    expect(screen.queryByTestId("sidebar-archived-view")).toBeNull();
    expect(screen.queryByTestId("sidebar-archived-entry")).toBeNull();
    expect(within(screen.getByRole("group", { name: "web" })).getByRole("button", { name: "dev, Talk old-web" })).toBeTruthy();
  });

  it("keeps SidebarFooter resilient at narrow widths with Settings, compact Account, and inset focus rings", async () => {
    await boot([session("here", "/repos/web", at(5))]);
    mount();
    const footer = screen.getByTestId("sidebar-footer");
    // The container is the frame around the row: a container query never styles the container itself, so the row's
    // own narrow padding and gap only apply when it sits inside it.
    expect(footer.className).not.toContain("@container/sidebar-footer");
    expect(footer.parentElement!.className).toContain("@container/sidebar-footer");
    expect(footer.className).toContain("overflow-hidden");
    expect(footer.className).toContain("@max-[260px]/sidebar-footer:px-1.5");
    expect(footer.className).toContain("flex-nowrap");
    for (const id of ["sidebar-footer-settings"]) {
      const btn = screen.getByTestId(id);
      expect(btn.className).toContain("shrink-0");
      expect(btn.className).toContain("focus-visible:ring-inset");
      // Shrinks with the footer's container query, never with hover or focus.
      expect(btn.className).toContain("@max-[260px]/sidebar-footer:size-6");
      // A square icon: no text-button padding left over to widen it past its size.
      expect(btn.className).not.toMatch(/(^|\s)px-\d/);
      expect(btn.className).not.toMatch(/(hover|focus-visible):(size|w|h|p[xy]?|m[lrxy]?)-/);
    }
    expect(screen.queryByTestId("sidebar-footer-settings-kbd")).toBeNull();
    // Update and Account sit at the far end, after a spacer.
    const spacer = within(footer).getByTestId("sidebar-footer-spacer");
    expect(spacer.className).toContain("flex-1");
    expect(spacer.compareDocumentPosition(within(footer).getByTestId("sidebar-account-compact")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByTestId("sidebar-footer-settings").compareDocumentPosition(spacer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // Titlebar buttons share the one title strip button: size, radius, optical icon sizing and inset focus rings.
    const titlebar = screen.getByTestId("sidebar-titlebar");
    for (const btn of within(titlebar).getAllByRole("button")) {
      expect(btn.className).toContain("size-7");
      expect(btn.className).toContain("rounded-md");
      expect(btn.className).toContain("focus-visible:ring-inset");
      expect(btn.className).toContain("[&_svg]:size-4");
    }
  });
});

it.each([[0, true], [1, false]] as const)("offers Select sessions only while there is one to select (%s)", async (count, off) => {
  await boot(count ? [session("here", "/repos/web", "2026-11-05T00:00:00Z")] : []);
  mount();
  fireEvent.keyDown(screen.getByTestId("sidebar-filter"), { key: "ArrowDown" });
  expect((await screen.findByTestId("view-select-sessions")).hasAttribute("data-disabled")).toBe(off);
});

describe("sidebar footer icon row", () => {
  it.each(["simple", "list"] as const)("renders Settings as an icon-only button without an inline shortcut hint and no usage button in the %s layout's footer", async (sidebarLayout) => {
    const { isMac } = await import("@/lib/platform");
    await boot([]);
    prefs.setPrefs({ sidebarLayout });
    mount();
    const footer = screen.getByTestId("sidebar-footer");
    const settings = within(footer).getByRole("button", { name: "Settings" });
    expect(within(settings).queryByTestId("sidebar-footer-settings-kbd")).toBeNull();
    expect(settings.textContent).toBe("");
    // The shortcut still reaches assistive tech through aria-keyshortcuts while the name stays "Settings".
    expect(settings.getAttribute("aria-keyshortcuts")).toBe(isMac ? "Meta+," : "Control+,");
    expect(within(footer).queryByTestId("sidebar-footer-usage")).toBeNull();
    expect(within(footer).queryByRole("button", { name: /usage/i })).toBeNull();
  });

  it.each(["simple", "list"] as const)("opens Settings and Pull requests from the %s layout's footer, and Issues from its named row", async (sidebarLayout) => {
    const { takePanelTab } = await import("@/lib/panelTab");
    await boot([session("here", "/repos/web", "2026-11-05T00:00:00Z")]);
    act(() => store.selectSession("here"));
    prefs.setPrefs({ sidebarLayout, panelOpen: false });
    const onOpenSettings = vi.fn();
    const onOpenIssues = vi.fn();
    render(<TooltipProvider><ProjectRail onHide={() => {}} onOpenSettings={onOpenSettings} onOpenAccount={() => {}} onOpenHome={() => {}} onNewSession={() => {}} onOpenIssues={onOpenIssues} onOpenAgents={() => {}} onOpenAutomations={() => {}} onOpenSkills={() => {}} onSearch={() => {}} /></TooltipProvider>);
    const footer = screen.getByTestId("sidebar-footer");
    fireEvent.click(within(footer).getByRole("button", { name: "Settings" }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    expect(within(footer).queryByRole("button", { name: "Issues" })).toBeNull();
    fireEvent.click(within(screen.getByTestId("destination-list")).getByRole("button", { name: "Issues" }));
    expect(onOpenIssues).toHaveBeenCalledTimes(1);
    takePanelTab();
    fireEvent.click(within(footer).getByRole("button", { name: "Pull requests" }));
    expect(prefs.getPrefs().panelOpen).toBe(true);
    expect(takePanelTab()).toBe("branch");
  });

  it.each(["simple", "list"] as const)("draws no Pull requests button in the %s layout while there is no repository to show", async (sidebarLayout) => {
    await boot([session("chat", chatsPath, "2026-11-05T00:00:00Z")]);
    prefs.setPrefs({ sidebarLayout });
    mount();
    const footer = screen.getByTestId("sidebar-footer");
    expect(within(footer).queryByRole("button", { name: "Pull requests" })).toBeNull();
    act(() => store.selectSession("chat"));
    expect(within(footer).queryByRole("button", { name: "Pull requests" })).toBeNull();
  });

  it("keeps the full account bar variant with Settings when showAccountFooter is on", async () => {
    await boot([]);
    mount({ showAccountFooter: true });
    expect(screen.queryByTestId("sidebar-footer")).toBeNull();
    expect(within(screen.getByTestId("sidebar-account-row")).getByRole("button", { name: "Settings" })).toBeTruthy();
  });
});

describe("row extras and unread reminders (PRO-179)", () => {
  it.each(["simple", "list"] as const)("renders background count updates and live drafts in the %s layout", async (sidebarLayout) => {
    const { setDraft, clearDrafts } = await import("@/lib/drafts");
    const { setTabStatus } = await import("@/lib/agentEvents");
    let additions = 12;
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args?: unknown) => {
      if (command === "list_workspaces") return [{ path: "/repos/web", name: "web", branch: "main", additions: 1, deletions: 1, branchAdditions: additions, branchDeletions: 4 }];
      return base(command, args);
    });
    const row = session("background", "/repos/web", "2026-11-05T00:00:00Z");
    row.tabs[0].status = "in_progress";
    await boot([row]);
    prefs.setPrefs({ sidebarLayout, colourLineCounts: false });
    // Default clean rows omit diff counts and draft preview lines.
    const { unmount } = mount();
    // Grouped by project, a working row says so in its age's place.
    await waitFor(() => expect(document.querySelector(sidebarLayout === "simple" ? '[data-testid="row-status-dot"]' : '[data-row-meta="time"]')).toBeTruthy());
    act(() => setDraft("background-tab", "Finish the\nregression test"));
    expect(screen.queryByTestId("row-draft")).toBeNull();
    expect(screen.queryByText("+12")).toBeNull();
    act(() => clearDrafts((id) => id === "background-tab"));
    unmount();

    // Opting in restores legacy diff counts and live draft previews.
    mount({ showRowExtras: true, showDraftPreview: true });
    // A working row ends in its time, as 02.04 draws it, in either layout; its lines show once it stops.
    await waitFor(() => expect(document.querySelector('[data-row-meta="time"]')).toBeTruthy());
    expect(screen.queryByText("+12")).toBeNull();
    expect(store.getSessionStore().selectedSessionId).not.toBe("background");
    additions = 27;
    await act(async () => setTabStatus(row.id, row.tabs[0].id, "completed"));
    expect(await screen.findByText("+27")).toBeTruthy();
    expect(screen.getByText("−4")).toBeTruthy();
    act(() => setDraft("background-tab", "Finish the\nregression test"));
    expect(screen.getByTestId("row-draft").textContent).toBe("Finish the regression test");
    expect(within(screen.getByTestId("row-draft")).getByRole("img", { name: "Draft" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Archive Talk background" })).toBeTruthy();
    act(() => clearDrafts((id) => id === "background-tab"));
    expect(screen.queryByTestId("row-draft")).toBeNull();
  });

  it.each(["simple", "list"] as const)("toggles the persisted flag with R without changing waiting state in the %s layout", async (sidebarLayout) => {
    const row = session("reminder", "/repos/web", "2026-11-05T00:00:00Z");
    row.tabs[0].status = "waiting";
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args?: unknown) => {
      if (command === "set_tabs_unread") {
        const { tabs, unread } = args as { tabs: { sessionId: string; tabId: string }[]; unread: boolean };
        sessions = sessions.map((entry) => ({ ...entry, tabs: entry.tabs.map((tab) => tabs.some((target) => target.sessionId === entry.id && target.tabId === tab.id) ? { ...tab, markedUnread: unread } : tab) }));
        return sessions.filter((entry) => tabs.some((target) => target.sessionId === entry.id));
      }
      return base(command, args);
    });
    await boot([row]);
    prefs.setPrefs({ sidebarLayout });
    mount();
    fireEvent.keyDown(screen.getByRole("button", { name: "Menu for Talk reminder" }), { key: "ArrowDown" });
    const menu = await screen.findByRole("menu");
    fireEvent.keyDown(menu, { key: "r", metaKey: true });
    expect(mocks.invoke.mock.calls.some(([command]) => command === "set_tabs_unread")).toBe(false);
    fireEvent.keyDown(menu, { key: "r" });
    await screen.findByRole("menuitem", { name: "Mark as read" });
    expect(mocks.invoke).toHaveBeenCalledWith("set_tabs_unread", { tabs: [{ sessionId: "reminder", tabId: "reminder-tab" }], unread: true });
    expect(store.getSessionStore().sessions[0].tabs[0]).toMatchObject({ markedUnread: true, status: "waiting" });
    fireEvent.keyDown(menu, { key: "r" });
    await screen.findByRole("menuitem", { name: "Mark as unread" });
    expect(store.getSessionStore().sessions[0].tabs[0]).toMatchObject({ markedUnread: false, status: "waiting" });
  });
});

describe("quick chats (#1464)", () => {
  const scratch = (id: string) => `/store/quick/${id}`;
  const quick = (id: string, modified: string, extra: Partial<SessionEntry> = {}) => session(id, scratch(id), modified, { kind: "quick", ...extra });
  const checkouts = { "/repos/web": [
    { path: "/repos/web", name: "web", branch: "main", head: "abc", isMain: true, managed: false, uncommitted: 0, additions: 0, deletions: 0, unpushed: 0, ahead: 0, behind: 0 },
    { path: "/repos/web/.worktrees/fix", name: "fix", branch: "raccoon/fix", head: "def", isMain: false, managed: true, uncommitted: 0, additions: 0, deletions: 0, unpushed: 0, ahead: 0, behind: 0 },
  ] };

  it("links a quick chat in scratch, or pointed outside every project, to nothing, and one pointed inside a project to it", async () => {
    const { conversationLink } = await import("./SessionSidebar");
    expect(conversationLink(quick("q1", "2026-11-01"), projects, chatsPath, checkouts)).toBeNull();
    expect(conversationLink(quick("q2", "2026-11-01", { cwd: "/Users/me/notes" }), projects, chatsPath, checkouts)).toBeNull();
    // A folder whose name only starts like the project's is not inside it.
    expect(conversationLink(quick("q3", "2026-11-01", { cwd: "/repos/website" }), projects, chatsPath, checkouts)).toBeNull();
    expect(conversationLink(quick("q4", "2026-11-01", { cwd: "/repos/web/src" }), projects, chatsPath, checkouts)).toMatchObject({ path: "/repos/web", name: "web", branch: "main" });
    // A worktree kept inside the project's folder names its own branch.
    expect(conversationLink(quick("q5", "2026-11-01", { cwd: "/repos/web/.worktrees/fix" }), projects, chatsPath, checkouts)).toMatchObject({ path: "/repos/web", name: "web", branch: "raccoon/fix" });
    // A project taken out of TerminalX does not take its quick chats back.
    expect(conversationLink(quick("q6", "2026-11-01", { cwd: "/repos/web" }), [{ ...projects[0], archived: true }], chatsPath, checkouts)).toBeNull();
  });

  it("makes no project of a quick chat: it is under Chats, or under the listed project it works in, archived ones too", async () => {
    const { groupConversations } = await import("./SessionSidebar");
    const entries = [
      quick("scratch", "2026-11-04"),
      quick("outside", "2026-11-03", { cwd: "/Users/me/notes" }),
      quick("inside", "2026-11-02", { cwd: "/repos/web/.worktrees/fix" }),
      quick("old", "2026-11-01", { archived: true }),
      quick("old-inside", "2026-11-01", { archived: true, cwd: "/repos/web" }),
      session("work", "/repos/web", "2026-11-01"),
    ];
    const { groups, chats, archivedChats } = groupConversations(entries, projects, chatsPath, checkouts, null, true, true);
    expect(groups.map((group) => group.path)).toEqual(["/repos/web"]);
    expect(groups[0].sessions.map((entry) => entry.id)).toEqual(["inside", "work"]);
    expect(groups[0].branches.inside).toBe("raccoon/fix");
    expect(groups[0].archived.map((entry) => entry.id)).toEqual(["old-inside"]);
    expect(chats.map((entry) => entry.id)).toEqual(["scratch", "outside"]);
    expect(archivedChats.map((entry) => entry.id)).toEqual(["old"]);
  });

  it("never brings a saved order's scratch path back as an empty project", async () => {
    const { groupConversations } = await import("./SessionSidebar");
    const order = { custom: true, sessions: ["scratch"], projects: [scratch("scratch"), "/repos/web"], revision: 1 };
    const { groups, chats } = groupConversations([quick("scratch", "2026-11-01")], projects, chatsPath, checkouts, null, true, false, "updated", order);
    expect(groups.map((group) => group.path)).toEqual(["/repos/web"]);
    expect(chats.map((entry) => entry.id)).toEqual(["scratch"]);
  });

  it("puts a quick chat another session started with its parent's project while the sidebar nests children", async () => {
    const { groupConversations } = await import("./SessionSidebar");
    const parent = session("lead", "/repos/web", "2026-11-01");
    const helper = quick("helper", "2026-11-02", { parent: { sessionId: "lead" } });
    expect(groupConversations([parent, helper], projects, chatsPath, checkouts, null, true, false, "updated", undefined, true).groups[0].sessions.map((entry) => entry.id)).toEqual(["helper", "lead"]);
    // Off, or with its parent not in the list, it is a chat like any other.
    expect(groupConversations([parent, helper], projects, chatsPath, checkouts, null, true, false).chats.map((entry) => entry.id)).toEqual(["helper"]);
    expect(groupConversations([helper], projects, chatsPath, checkouts, null, true, false, "updated", undefined, true).chats.map((entry) => entry.id)).toEqual(["helper"]);
    // Parents that loop nest nothing.
    const a = quick("a", "2026-11-02", { parent: { sessionId: "b" } });
    const b = quick("b", "2026-11-01", { parent: { sessionId: "a" } });
    expect(groupConversations([a, b], projects, chatsPath, checkouts, null, true, false, "updated", undefined, true).chats.map((entry) => entry.id)).toEqual(["a", "b"]);
  });

  it("gives a quick chat pointed into a project a row of its own, by its title, with the branch's sessions as tabs", async () => {
    prefs.setPrefs({ branchSessions: "tabs" });
    await boot([
      session("here", "/repos/web", "2026-11-01T10:00:00Z"),
      quick("older", "2026-11-01T09:00:00Z", { cwd: "/repos/web" }),
      quick("newer", "2026-11-01T11:00:00Z", { cwd: "/repos/web/src" }),
    ]);
    mount();
    const web = screen.getByRole("group", { name: "web" });
    const rows = [...web.querySelectorAll("[data-row-sessions]")].map((row) => row.getAttribute("data-row-sessions"));
    expect(rows).toEqual(["newer", "here", "older"]);
    expect(within(web).getByRole("button", { name: "Talk older" })).toBeTruthy();
    expect(within(web).getByRole("button", { name: "Talk newer" })).toBeTruthy();
    expect(within(web).getByRole("button", { name: "main, Talk here" })).toBeTruthy();
  });

  it("lists quick chats by title under Chats, never a group named by an id, and says where each runs in its tooltip", async () => {
    const id = "01a1ce55-efc8-7be2-9a00-5f1e2a3b4c5d";
    const named = quick(id, "2026-11-03", { title: "Review the diff" });
    await boot([
      { ...named, tabs: named.tabs.map((tab) => ({ ...tab, title: "Review the diff" })) },
      quick("pointed", "2026-11-02", { cwd: "/Users/me/notes" }),
      quick("pinned", "2026-11-01", { pinned: true }),
      session("here", "/repos/web", "2026-11-01"),
    ]);
    mount();
    expect(screen.queryByRole("group", { name: id })).toBeNull();
    expect(screen.getByTestId("conversation-list").textContent).not.toContain(id);
    expect(rowsIn(screen.getByRole("region", { name: "Chats" }))).toEqual(["Scratch folder · Review the diff", "notes · Talk pointed"]);
    expect(screen.getAllByRole("group").map((group) => group.getAttribute("aria-label")).filter(Boolean)).not.toContain(id);
  });
});

describe("custom order (PRO-169)", () => {
  it("uses the saved order inside the archive and restores recency when off", async () => {
    const { archivedConversations, groupConversations } = await import("./SessionSidebar");
    const entries = [session("recent", "/repos/web", "2026-11-02", { archived: true }), session("older", "/repos/web", "2026-11-01", { archived: true })];
    const order = { custom: true, sessions: ["older", "recent"], projects: [], revision: 1 };
    expect(archivedConversations(entries, "updated", order).map((s) => s.id)).toEqual(["older", "recent"]);
    expect(archivedConversations(entries, "updated", { ...order, custom: false }).map((s) => s.id)).toEqual(["recent", "older"]);
    expect(groupConversations(entries, projects, chatsPath, {}, null, true, true, "updated", order).groups[0].archived.map((s) => s.id)).toEqual(["older", "recent"]);
  });
  it("restores recency when off without losing either saved order, and keeps new sessions first", async () => {
    const { groupConversations } = await import("./SessionSidebar");
    const order = { custom: true, sessions: ["older", "recent"], projects: ["/repos/other", "/repos/web"], revision: 1 };
    const entries = [session("recent", "/repos/web", "2026-11-02"), session("older", "/repos/web", "2026-11-01"), session("other", "/repos/other", "2026-11-01")];
    const attached = [...projects, { path: "/repos/other", name: "other", kind: "git" as const }];
    const grouped = (custom: boolean, list = entries) => groupConversations(list, attached, chatsPath, {}, null, true, false, "updated", { ...order, custom });
    expect(grouped(true).groups.map((g) => g.path)).toEqual(["/repos/other", "/repos/web"]);
    expect(grouped(true).groups[1].sessions.map((s) => s.id)).toEqual(["older", "recent"]);
    expect(grouped(false).groups[0].sessions.map((s) => s.id)).toEqual(["recent", "older"]);
    expect(grouped(true).groups[1].sessions.map((s) => s.id)).toEqual(["older", "recent"]);
    expect(grouped(true, [...entries, session("new", "/repos/web", "2026-11-03")]).groups[1].sessions.map((s) => s.id)).toEqual(["new", "older", "recent"]);
  });
  it("uses one mutually exclusive View sort in both sidebar layouts", async () => {
    const ordering = await import("@/lib/sidebarOrder");
    let saved = { custom: false, sessions: ["older", "recent"], projects: [], revision: 10 };
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args?: unknown) => {
      if (command === "set_sidebar_order") {
        saved = { ...saved, ...(args as { patch: object }).patch, revision: saved.revision + 1 };
        return saved;
      }
      return base(command, args);
    });
    await boot([session("recent", "/repos/web", "2026-11-02", { branch: "recent" }), session("older", "/repos/web", "2026-11-01", { branch: "raccoon/quiet-amber-fox" })]);
    await act(async () => { await ordering.saveSidebarOrder({ custom: false }); });
    mount();
    fireEvent.keyDown(screen.getByTestId("sidebar-filter"), { key: "ArrowDown" });
    fireEvent.keyDown(await screen.findByRole("menuitem", { name: /^Sort by/ }), { key: "ArrowRight" });
    expect((await screen.findByRole("menuitemradio", { name: "Last response" })).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("menuitemradio", { name: "Manual order" }).getAttribute("aria-checked")).toBe("false");
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Manual order" }));
    // The handle names the displayed conversation, not its hidden generated branch.
    await screen.findByRole("button", { name: "Reorder Talk older" });
    const rowIds = () => [...screen.getByTestId("conversation-list").querySelectorAll("[data-row-sessions]")].map((row) => row.getAttribute("data-row-sessions"));
    expect(rowIds()).toEqual(["older", "recent"]);
    act(() => prefs.setPrefs({ sidebarLayout: "list" }));
    await screen.findByRole("button", { name: "Reorder Talk older" });
    expect(rowIds()).toEqual(["older", "recent"]);
    const choose = async (currentLabel: string, nextLabel: string, expectedPref: "updated" | "created" | "custom") => {
      fireEvent.keyDown(screen.getByTestId("sidebar-filter"), { key: "ArrowDown" });
      fireEvent.keyDown(await screen.findByRole("menuitem", { name: /^Sort by/ }), { key: "ArrowRight" });
      const choices = await Promise.all(["Last response", "Created", "Manual order"].map((name) => screen.findByRole("menuitemradio", { name })));
      expect(choices.filter((item) => item.getAttribute("aria-checked") === "true").map((item) => item.textContent?.trim())).toEqual([currentLabel]);
      fireEvent.click(screen.getByRole("menuitemradio", { name: nextLabel }));
      await waitFor(() => expect(prefs.getPrefs().sidebarSort).toBe(expectedPref));
    };
    await choose("Manual order", "Created", "created");
    expect(rowIds()).toEqual(["recent", "older"]);
    expect(screen.queryByRole("button", { name: /Reorder/ })).toBeNull();
    await choose("Created", "Manual order", "custom");
    expect(rowIds()).toEqual(["older", "recent"]);
    await choose("Manual order", "Last response", "updated");
    expect(rowIds()).toEqual(["recent", "older"]);
    expect(screen.queryByRole("button", { name: /Reorder/ })).toBeNull();
    expect(saved.sessions).toEqual(["older", "recent"]);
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

describe("calm sidebar status pills", () => {
  it("maps working, waiting/approval, and error states to crisp pills and suppresses them when idle or showing diff stats", () => {
    const desc = (icon: string, label: string) => ({ id: icon, icon, label, detail: label, color: "info" }) as never;
    expect(rowStatusPill(desc("working", "Working"))).toEqual({ tone: "working", label: "Working" });
    expect(rowStatusPill(desc("approval", "Needs approval"))).toEqual({ tone: "waiting", label: "Needs you" });
    expect(rowStatusPill(desc("attention", "Needs attention"))).toEqual({ tone: "waiting", label: "Needs you" });
    expect(rowStatusPill(desc("failing", "Checks failing"))).toEqual({ tone: "error", label: "Checks failing" });
    expect(rowStatusPill(desc("attention", "Needs attention"), { hasDiffStats: true })).toBeNull();
    expect(rowStatusPill(desc("approval", "Needs approval"), { hasDiffStats: true })).toBeNull();
    expect(rowStatusPill(desc("failing", "Checks failing"), { hasDiffStats: true })).toBeNull();
    expect(rowStatusPill(desc("none", "Idle"))).toBeNull();
    expect(rowStatusPill(desc("uncommitted", "Uncommitted"))).toBeNull();
    expect(rowStatusPill(desc("merged", "Merged"))).toBeNull();
  });

  it("renders a yielding status pill for working rows, suppresses the pill when diff stats are shown, and omits it for idle rows", async () => {
    const now = new Date().toISOString();
    const active = session("working-1", "/repos/web", now, {
      cwd: "/repos/web/.worktrees/tokens",
      branch: "feat/tokens",
      title: "Ship tokens",
      tabs: [{ id: "working-1-tab", title: "Ship tokens", harness: "claude", model: "", permissionMode: "auto", status: "in_progress", created: now, modified: now }],
    });
    const waitingWithDiff = session("waiting-diff", "/repos/web", now, {
      cwd: "/repos/web/.worktrees/polish",
      branch: "feat/polish",
      title: "Polish calm workbench shell chrome",
      tabs: [{ id: "waiting-diff-tab", title: "Polish calm workbench shell chrome", harness: "claude", model: "", permissionMode: "auto", status: "waiting", created: now, modified: now }],
    });
    const waitingNoDiff = session("waiting-clean", "/repos/web", now, {
      cwd: "/repos/web/.worktrees/canary",
      branch: "feat/canary",
      title: "Approve canary signing secret",
      tabs: [{ id: "waiting-clean-tab", title: "Approve canary signing secret", harness: "claude", model: "", permissionMode: "auto", status: "waiting", created: now, modified: now }],
    });
    const idle = session("idle-1", "/repos/web", now, {
      cwd: "/repos/web/.worktrees/quiet",
      branch: "feat/quiet",
      title: "Quiet chat",
      tabs: [{ id: "idle-1-tab", title: "Quiet chat", harness: "claude", model: "", permissionMode: "auto", status: "idle", created: now, modified: now }],
    });
    const prevInvoke = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args?: unknown) => {
      if (command === "list_workspaces") {
        return [
          { path: "/repos/web", name: "web", branch: "main", head: "abc", isMain: true, managed: false, uncommitted: 0, additions: 0, deletions: 0, unpushed: 0, ahead: 0, behind: 0 },
          { path: "/repos/web/.worktrees/polish", name: "polish", branch: "feat/polish", head: "def", isMain: false, managed: true, uncommitted: 2, additions: 142, deletions: 38, unpushed: 0, ahead: 0, behind: 0 },
          { path: "/repos/web/.worktrees/canary", name: "canary", branch: "feat/canary", head: "ghi", isMain: false, managed: true, uncommitted: 0, additions: 0, deletions: 0, unpushed: 0, ahead: 0, behind: 0 },
        ];
      }
      return prevInvoke(command, args);
    });
    await boot([active, waitingWithDiff, waitingNoDiff, idle]);
    // The default sidebar has a word only on the rows that want something: no spinner, circle or word on the others.
    const { unmount } = mount();
    const defaultList = screen.getByTestId("conversation-list");
    const wordOf = (id: string) => defaultList.querySelector<HTMLElement>(`[data-row-sessions="${id}"] [data-testid="row-status-pill"]`);
    expect(defaultList.querySelectorAll('[data-testid="row-status-pill"]')).toHaveLength(2);
    expect(defaultList.querySelectorAll("[data-session-status]")).toHaveLength(0);
    // A row that needs you says so in amber, in place of its mark and its age; a working row has a turning mark, an idle row none.
    const dotOf = (id: string) => defaultList.querySelector(`[data-row-sessions="${id}"] [data-testid="row-status-dot"]`);
    expect(wordOf("waiting-clean")?.textContent).toBe("Needs you");
    expect(wordOf("waiting-clean")?.dataset.statusTone).toBe("waiting");
    expect(wordOf("waiting-clean")?.className).toContain("group-hover/row:opacity-0");
    expect(wordOf("waiting-clean")?.closest("[data-row-sessions]")?.querySelector('[data-row-meta="time"]')).toBeNull();
    expect(dotOf("waiting-clean")).toBeNull();
    expect(wordOf("waiting-diff")?.textContent).toBe("Needs you");
    expect(dotOf("working-1")?.getAttribute("data-status-tone")).toBe("working");
    expect(dotOf("working-1")?.querySelector("[data-status-pinwheel]")?.getAttribute("data-status-pinwheel")).toBe("working");
    expect(dotOf("working-1")?.className).toContain("group-hover/row:opacity-0");
    expect(dotOf("idle-1")).toBeNull();
    unmount();

    // Opting in restores legacy status pills, leading marks, and diff-stat pill suppression.
    mount({ showStatusPills: true, showStatusMarks: true, showRowExtras: true });

    const list = screen.getByTestId("conversation-list");
    const workingRow = list.querySelector('[data-row-sessions="working-1"]') as HTMLElement;
    const waitingDiffRow = list.querySelector('[data-row-sessions="waiting-diff"]') as HTMLElement;
    const waitingCleanRow = list.querySelector('[data-row-sessions="waiting-clean"]') as HTMLElement;
    const idleRow = list.querySelector('[data-row-sessions="idle-1"]') as HTMLElement;
    expect(workingRow).toBeTruthy();
    expect(waitingDiffRow).toBeTruthy();
    expect(waitingCleanRow).toBeTruthy();
    expect(idleRow).toBeTruthy();

    const pill = within(workingRow).getByTestId("row-status-pill");
    expect(pill.textContent).toBe("Working");
    expect(pill.getAttribute("data-status-tone")).toBe("working");
    expect(pill.getAttribute("aria-hidden")).toBe("true");
    expect(pill.querySelector(".text-info")).toBeTruthy();
    expect(pill.className).toContain("group-hover/row:opacity-0");
    expect(within(workingRow).getByRole("button", { name: "feat/tokens, Ship tokens" })).toBeTruthy();

    // Waiting row WITH git diff stats suppresses the redundant text pill so the title keeps horizontal room,
    // while keeping its colored status mark and +142 -38 diff counters.
    await waitFor(() => expect(within(waitingDiffRow).queryByTestId("row-status-pill")).toBeNull());
    expect(waitingDiffRow.querySelector('[data-session-status]')?.getAttribute("data-status-label")).toBe("Needs you");
    expect(within(waitingDiffRow).getByText("+142")).toBeTruthy();
    expect(within(waitingDiffRow).getByRole("button", { name: "feat/polish, Polish calm workbench shell chrome" })).toBeTruthy();

    // Waiting row WITHOUT diff stats keeps its word.
    const cleanPill = within(waitingCleanRow).getByTestId("row-status-pill");
    expect(cleanPill.textContent).toBe("Needs you");
    expect(cleanPill.getAttribute("data-status-tone")).toBe("waiting");
    expect(cleanPill.querySelector(".text-warning")).toBeTruthy();

    expect(within(idleRow).queryByTestId("row-status-pill")).toBeNull();
    expect(within(idleRow).getByRole("button", { name: "feat/quiet, Quiet chat" })).toBeTruthy();
  });
});

describe("what a waiting session wants (A036)", () => {
  const at = "2026-12-30T09:00:00Z";
  // Each on a branch of its own: chats on one branch share a row.
  const wanting = (id: string, activity: string | null, status = "waiting") => session(id, "/repos/web", at, {
    title: `Talk ${id}`, branch: id, worktreeName: id, cwd: `/repos/web/.worktrees/${id}`,
    rowStatus: { tabs: [{ status, activity }] } as never,
    tabs: [{ id: `${id}-tab`, title: `Talk ${id}`, harness: "claude", model: "", permissionMode: "auto", status, activity, created: at, modified: at } as never],
  });

  it("says approval, question and plan apart, and has no word on a working or idle row", async () => {
    await boot([wanting("asks", "needs_answer"), wanting("runs", "needs_permission"), wanting("plans", "review_plan"), wanting("setup", "setup_failed", "idle"), wanting("busy", null, "in_progress"), wanting("calm", null, "idle")]);
    mount();
    const word = (id: string) => document.querySelector(`[data-row-sessions="${id}"] [data-testid="row-status-pill"]`)?.textContent ?? null;
    expect([word("asks"), word("runs"), word("plans"), word("setup"), word("busy"), word("calm")]).toEqual(["Question", "Approval", "Plan to read", "Setup failed", null, null]);
    // A screen reader is not told of an approval either.
    expect(screen.getByRole("button", { name: /Talk asks$/, description: /Question/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Talk asks$/, description: /approval/i })).toBeNull();
  });

  it("says on the folded line of a branch what the most pressing chat behind it wants, and nothing once it is unfolded", async () => {
    const onMain = (id: string, activity: string | null, status: string) => ({ ...wanting(id, activity, status), branch: "main", worktreeName: null, cwd: "/repos/web", rowStatus: undefined }) as SessionEntry;
    await boot([onMain("busy", null, "in_progress"), onMain("asks", "needs_answer", "waiting"), onMain("runs", "needs_permission", "waiting"), onMain("calm", null, "idle")]);
    act(() => store.selectSession(null));
    mount();
    const line = screen.getByRole("button", { name: /^main/, expanded: false });
    const word = () => within(line).queryByTestId("row-status-pill")?.textContent;
    expect(word()).toBe("Approval");
    expect(line.getAttribute("aria-describedby")).toBeTruthy();
    expect(document.getElementById(line.getAttribute("aria-describedby")!)?.textContent).toBe("Approval: Talk runs. Question: Talk asks");
    // The approval is given: the question is next.
    await act(async () => store.patchTab("runs", "runs-tab", { status: "in_progress", activity: null } as never));
    await waitFor(() => expect(word()).toBe("Question"));
    fireEvent.click(line);
    expect(word()).toBeUndefined();
    expect(line.getAttribute("aria-describedby")).toBeNull();
    expect(document.querySelector('[data-row-sessions="asks"] [data-testid="row-status-pill"]')?.textContent).toBe("Question");
  });

  it("does not let a chat that works hide another's conflict on the folded line", () => {
    const of = (id: string) => SESSION_STATUSES.find((status) => status.id === id)!;
    const chats = ["works", "checks", "conflict", "calm"].map((id) => ({ id }));
    const wants = wantsAmong(chats, { works: of("working"), checks: of("checks_failing"), conflict: of("merge_conflict"), calm: of("no_changes") });
    expect(wants.map(({ session, pill }) => [session.id, pill.label])).toEqual([["conflict", "Merge conflict"], ["checks", "Checks failing"]]);
    expect(wantsAmong(chats, { works: of("working") })).toEqual([]);
  });

  it("names a merge conflict and failing checks, with the pull request for a screen reader", () => {
    const status = (id: string, icon: string, label: string) => ({ id, icon, label, detail: label, color: "accent", tooltip: "", pr: 48 });
    expect(rowStatusPill(status("merge_conflict", "attention", "Needs you"))).toEqual({ tone: "waiting", label: "Merge conflict" });
    expect(rowStatusPill(status("checks_failing", "failing", "Checks failing"))).toEqual({ tone: "error", label: "Checks failing" });
    expect(rowStatusText(status("merge_conflict", "attention", "Needs you"))).toBe("Merge conflict · PR #48");
  });
});

describe("the second line of a row (A065)", () => {
  const at = "2026-12-30T09:00:00Z";
  const pr = (branch: string, checks: string) => ({ tabs: [], branch, branchStatus: { branch, checked: true, headMatches: true, pr: { number: 48, state: "OPEN", draft: false, mergeable: "MERGEABLE", mergeStateStatus: "UNSTABLE", checks, inMergeQueue: false } } });
  const tabOf = (id: string, status: string, extra: object = {}) => [{ id: `${id}-tab`, title: `Talk ${id}`, harness: "claude", model: "", permissionMode: "auto", status, created: at, modified: at, ...extra } as never];
  const lineOf = (id: string) => document.querySelector<HTMLElement>(`[data-row-sessions="${id}"] [data-testid="row-second-line"]`);

  it("shows what a chat asks or said last, else its branch and pull request, else nothing", async () => {
    const base = mocks.invoke.getMockImplementation()!;
    const read: string[] = [];
    mocks.invoke.mockImplementation(async (command: string, args?: unknown) => {
      if (command !== "session_summaries") return base(command, args);
      const { sessionIds } = args as { sessionIds: string[] };
      read.push(...sessionIds);
      return sessionIds.map((sessionId) => ({ sessionId, tabId: "", lastPrompt: "Pick one", lastReply: "I compared three.\nThe smallest one does all you need.", waitingOn: sessionId === "asks" ? "Which date library do you want?" : null, updatedAt: at }));
    });
    await boot([
      session("asks", "/repos/web", at, { branch: "dates", tabs: tabOf("asks", "waiting", { activity: "needs_answer" }) }),
      session("unread", "/repos/web", at, { worktreeName: "prices", cwd: "/repos/web/.worktrees/prices", branch: "prices", tabs: tabOf("unread", "completed", { markedUnread: true }) }),
      session("failing", "/repos/web", at, { worktreeName: "sort-orders", branch: "sort-orders", rowStatus: pr("sort-orders", "FAILURE") as never }),
      session("calm", "/repos/web", at, { branch: "main" }),
    ]);
    act(() => store.selectSession(null));
    mount();
    await waitFor(() => expect(lineOf("asks")?.textContent).toBe("Which date library do you want?"));
    expect(lineOf("unread")?.textContent).toBe("“I compared three. The smallest one does all you need.”");
    // The row's own word says that the checks fail, so the line does not say it twice.
    await waitFor(() => expect(lineOf("failing")?.textContent).toMatch(/^sort-orders · PR #48/));
    expect(lineOf("calm")).toBeNull();
    // Only the two that want the text were read, once each.
    expect(read.sort()).toEqual(["asks", "unread"]);
    act(() => prefs.setPrefs({ sidebarSecondLine: false }));
    for (const id of ["asks", "unread", "failing", "calm"]) expect(lineOf(id)).toBeNull();
    act(() => prefs.setPrefs({ sidebarSecondLine: true }));
  });
});

describe("setting a chat aside (W10)", () => {
  const before = "2026-12-30T09:00:00Z";
  const main = () => [...document.querySelectorAll<HTMLElement>("[data-row-sessions]")].filter((row) => !row.closest('[data-testid="set-aside"]')).map((row) => row.dataset.rowSessions);
  const calls = () => mocks.invoke.mock.calls.filter(([command]) => command === "set_session_set_aside").map(([, args]) => args);
  // Without an answer about the rows nothing is left out of the list.
  beforeEach(() => {
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args?: unknown) => (command === "session_row_statuses" ? {} : base(command, args)));
  });

  it("leaves the list for a line at its end, comes back when it asks, and stays back once that is answered", async () => {
    await boot([session("aside", "/repos/web", before, { branch: "a" }), session("stays", "/repos/web", before, { branch: "b" })]);
    act(() => store.selectSession(null));
    mount();
    expect(screen.queryByTestId("set-aside")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Menu for Talk aside" }));
    fireEvent.keyDown(await screen.findByRole("menuitem", { name: "Set aside" }), { key: "ArrowRight" });
    await act(async () => fireEvent.click(await screen.findByRole("menuitem", { name: /^Until tomorrow/ })));
    const [{ sessionId, aside, until }] = calls() as { sessionId: string; aside: boolean; until: string }[];
    expect([sessionId, aside, new Date(until).getHours()]).toEqual(["aside", true, 9]);
    expect(new Date(until).getTime()).toBeGreaterThan(Date.now());
    await waitFor(() => expect(main()).toEqual(["stays"]));
    const line = screen.getByRole("button", { name: "Set aside, 1" });
    expect(line.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(line);
    expect(within(screen.getByTestId("set-aside")).getByRole("button", { name: "Bring back Talk aside" })).toBeTruthy();

    // It asks: it is in the list at once, and its mark goes.
    await act(async () => store.patchTab("aside", "aside-tab", { status: "waiting" }));
    await waitFor(() => expect(main()).toContain("aside"));
    expect(screen.queryByTestId("set-aside")).toBeNull();
    await waitFor(() => expect(calls().at(-1)).toEqual({ sessionId: "aside", aside: false, until: null }));
    // Answered, it must not be gone again.
    await act(async () => store.patchTab("aside", "aside-tab", { status: "in_progress" }));
    expect(main()).toContain("aside");
  });

  it("brings a chat back by hand, and keeps the open one in the list", async () => {
    await boot([session("aside", "/repos/web", before, { branch: "a", setAside: { until: null, at: before } }), session("stays", "/repos/web", before, { branch: "b" })]);
    act(() => store.selectSession("aside"));
    mount();
    expect(main()).toContain("aside");
    expect(screen.queryByTestId("set-aside")).toBeNull();
    act(() => store.selectSession("stays"));
    expect(main()).toEqual(["stays"]);
    fireEvent.click(screen.getByRole("button", { name: "Set aside, 1" }));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Bring back Talk aside" })));
    await waitFor(() => expect(main()).toContain("aside"));
  });

  it("comes back with a chat it started that asks something", async () => {
    await boot([
      session("lead", "/repos/web", before, { branch: "a", setAside: { until: null, at: before } }),
      session("started", "/repos/web", before, { branch: "b", parent: { sessionId: "lead" } as never }),
      session("other", "/repos/web", before, { branch: "c" }),
    ]);
    act(() => store.selectSession(null));
    mount();
    expect(main()).toEqual(["other"]);
    await act(async () => store.patchTab("started", "started-tab", { status: "waiting" }));
    await waitFor(() => expect(main()).toEqual(expect.arrayContaining(["lead", "started", "other"])));
  });

  it("shows it while the row states cannot be read, and leaves it again once they can", async () => {
    const base = mocks.invoke.getMockImplementation()!;
    let readable = false;
    mocks.invoke.mockImplementation(async (command: string, args?: unknown) => {
      if (command !== "session_row_statuses") return base(command, args);
      if (!readable) throw new Error("the runtime is away");
      return {};
    });
    const rows = await import("@/lib/sessionRowStatus");
    await boot([session("aside", "/repos/web", before, { branch: "a", setAside: { until: null, at: before } }), session("stays", "/repos/web", before, { branch: "b" })]);
    act(() => store.selectSession(null));
    mount();
    await waitFor(() => expect(main()).toEqual(expect.arrayContaining(["aside", "stays"])));
    // Shown, but its mark is not taken off.
    expect(calls()).toEqual([]);
    readable = true;
    await act(async () => rows.refreshSessionRowSoon("aside"));
    await waitFor(() => expect(main()).toEqual(["stays"]));
  });

  it("does not offer it for a chat that needs the person now, and says why", async () => {
    await boot([session("asks", "/repos/web", before, { branch: "a", tabs: [{ id: "asks-tab", title: "Talk asks", harness: "claude", model: "", permissionMode: "auto", status: "waiting", created: before, modified: before }] })]);
    mount();
    fireEvent.click(screen.getByRole("button", { name: "Menu for Talk asks" }));
    const item = await screen.findByRole("menuitem", { name: /^Set aside/ });
    expect(item.textContent).toContain("Not while it needs you");
    expect(item.hasAttribute("data-disabled")).toBe(true);
  });
});

describe("zero-shift hover overlays, keyboard nav, and scroll restoration", () => {
  it("renders RowActions as an absolute overlay with surface-matched scrim attributes and opacity-yielding row meta", async () => {
    const at = new Date().toISOString();
    await boot([
      session("s1", "/repos/web", at, { branch: "main" }),
      session("s2", "/repos/web", at, { branch: "feat/hover" }),
    ]);
    act(() => store.selectSession("s1"));
    mount();

    const list = screen.getByTestId("conversation-list");
    expect(list.className).toContain("scrollbar-gutter-stable");

    const selectedRow = list.querySelector('[data-row-sessions="s1"]') as HTMLElement;
    const idleRow = list.querySelector('[data-row-sessions="s2"]') as HTMLElement;
    expect(selectedRow.getAttribute("data-row-selected")).toBe("true");
    expect(idleRow.getAttribute("data-row-selected")).toBeNull();

    const rowActions = idleRow.querySelector("[data-row-actions]") as HTMLElement;
    expect(rowActions.className).toContain("absolute");
    expect(rowActions.className).toContain("right-1");
    expect(rowActions.className).not.toContain("hidden");

    const rowMeta = idleRow.querySelector('[data-row-meta="time"]') as HTMLElement;
    expect(rowMeta.className).toContain("group-hover/row:opacity-0");
    expect(rowMeta.className).toContain("empty:hidden");

    // Project header RowActions aligns flush right when expanded (showing only ⋮ + +), and reserves space for the fold chevron when collapsed.
    const web = screen.getByRole("group", { name: "web" });
    const projectHeader = within(web).getByRole("button", { name: "web" }).parentElement!;
    const projectActions = projectHeader.querySelector("[data-row-actions]") as HTMLElement;
    expect(projectActions.className).toContain("absolute");
    expect(projectActions.className).toContain("right-1");
    expect(within(projectActions).getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual(["Project menu for web", "New session in web"]);
    expect(within(rowActions).getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual(["Archive Talk s2", "Menu for Talk s2"]);
    fireEvent.click(within(web).getByRole("button", { name: "web" }));
    expect(projectActions.className).toContain("right-6");
  });

  it("supports ArrowDown/ArrowUp/Home/End/Escape keyboard navigation and skips collapsed project rows", async () => {
    const at = new Date().toISOString();
    await boot([
      session("s1", "/repos/web", at, { branch: "main" }),
      session("s2", "/repos/web", at, { branch: "feat/nav" }),
    ]);
    mount();

    const projectBtn = screen.getByRole("button", { name: "web" });
    const s1Btn = screen.getByRole("button", { name: "main, Talk s1" });
    const s2Btn = screen.getByRole("button", { name: "feat/nav, Talk s2" });

    projectBtn.focus();
    fireEvent.keyDown(projectBtn, { key: "ArrowDown" });
    expect(document.activeElement).toBe(s1Btn);
    fireEvent.keyDown(s1Btn, { key: "End" });
    expect(document.activeElement).toBe(s2Btn);
    fireEvent.keyDown(s2Btn, { key: "ArrowUp" });
    expect(document.activeElement).toBe(s1Btn);
    fireEvent.keyDown(s1Btn, { key: "Home" });
    expect(document.activeElement).toBe(projectBtn);

    // Escape clears picked sessions when bulk picking is active.
    act(() => selection.togglePicked(["s1"]));
    expect(selection.getPickedSessions()).toEqual(["s1"]);
    fireEvent.keyDown(projectBtn, { key: "Escape" });
    expect(selection.getPickedSessions()).toEqual([]);

    // Collapsing the project marks its rows inert so ArrowDown skips them cleanly.
    fireEvent.click(projectBtn);
    projectBtn.focus();
    fireEvent.keyDown(projectBtn, { key: "ArrowDown" });
    expect(document.activeElement).toBe(projectBtn);
  });

  it("preserves conversation-list scrollTop across sidebar collapse/remount", async () => {
    const { resetSavedSidebarScrollTop } = await import("./SessionSidebar");
    resetSavedSidebarScrollTop();
    const at = new Date().toISOString();
    await boot([session("s1", "/repos/web", at, { branch: "main" })]);

    const first = mount();
    const list1 = screen.getByTestId("conversation-list");
    list1.scrollTop = 180;
    fireEvent.scroll(list1);
    first.unmount();

    mount();
    const list2 = screen.getByTestId("conversation-list");
    expect(list2.scrollTop).toBe(180);
    resetSavedSidebarScrollTop();
  });

  it("marks pinned rows with a subtle Pin glyph, and parts them with space, when the Pinned header is hidden", async () => {
    const at = new Date().toISOString();
    await boot([
      session("p1", "/repos/web", at, { branch: "feat/pinned", title: "Pinned thread", pinned: true }),
      session("s2", "/repos/web", at, { branch: "main", title: "Regular thread" }),
    ]);

    const first = mount();
    const pinnedGroup = screen.getByTestId("pinned-group");
    expect(pinnedGroup.className).toContain("mb-3");
    expect(pinnedGroup.className).not.toContain("border");
    expect(within(pinnedGroup).getByLabelText("Pinned")).toBeTruthy();
    first.unmount();

    // With showPinnedHeader enabled, the Pinned group header carries the pin icon so rows omit the duplicate glyph.
    mount({ showPinnedHeader: true });
    const headerGroup = screen.getByTestId("pinned-group");
    expect(headerGroup.className).not.toContain("border-b");
    expect(within(headerGroup).queryByLabelText("Pinned")).toBeNull();
  });

  it("shows one trailing status pinwheel on active rows by default and lines every title up with idle rows", async () => {
    const now = new Date().toISOString();
    const working = session("w1", "/repos/web", now, {
      title: "Active task",
      branch: "feat/active",
      cwd: "/repos/web/.worktrees/active",
      tabs: [{ id: "w1-tab", title: "Active task", harness: "claude", model: "", permissionMode: "auto", status: "in_progress", created: now, modified: now }],
    });
    const waiting = session("wait1", "/repos/web", now, {
      title: "Waiting task",
      branch: "feat/waiting",
      cwd: "/repos/web/.worktrees/waiting",
      tabs: [{ id: "wait1-tab", title: "Waiting task", harness: "claude", model: "", permissionMode: "auto", status: "waiting", created: now, modified: now }],
    });
    const idle = session("i1", "/repos/web", now, {
      title: "Quiet idle task",
      branch: "feat/idle",
      cwd: "/repos/web/.worktrees/idle",
      tabs: [{ id: "i1-tab", title: "Quiet idle task", harness: "claude", model: "", permissionMode: "auto", status: "idle", created: now, modified: now }],
    });
    await boot([working, waiting, idle]);
    mount();
    const list = screen.getByTestId("conversation-list");
    // Rows used to lead with a second live dot as well; an active row now carries one mark, after its title.
    expect(list.querySelectorAll('[data-testid="live-row-status"]')).toHaveLength(0);
    const row = (id: string) => list.querySelector(`[data-row-sessions~="${id}"]`) as HTMLElement;
    const trailing = (id: string) => row(id).querySelector('[data-testid="row-status-dot"] [data-status-pinwheel]')?.getAttribute("data-status-pinwheel") ?? null;
    expect(trailing("w1")).toBe("working");
    expect(row("wait1").querySelector('[data-testid="row-status-pill"]')?.textContent).toBe("Needs you");
    expect(trailing("i1")).toBeNull();
    // Nothing visible sits before the title, so an active row's title starts where an idle row's does.
    const leading = (id: string) => {
      const title = row(id).querySelector("[data-row-title]") as HTMLElement;
      return [...title.parentElement!.children].slice(0, [...title.parentElement!.children].indexOf(title)).filter((el) => !(el as HTMLElement).hidden).map((el) => el.outerHTML);
    };
    expect(leading("w1")).toEqual([]);
    expect(leading("wait1")).toEqual([]);
    expect(leading("i1")).toEqual([]);
    // Screen readers still hear each row's status.
    expect(row("w1").querySelector("[hidden]")?.textContent).toBe("Working");
  });

  it("extracts Windows backslash basenames in View -> Advanced -> Filters -> Project", async () => {
    const now = new Date().toISOString();
    prefs.setPrefs({ sidebarProject: "C:\\Users\\dev\\code\\win-repo" });
    try {
      await boot([session("s1", "/repos/web", now, { branch: "main" })]);
      mount();
      fireEvent.click(screen.getByTestId("sidebar-filter"));
      fireEvent.click(await screen.findByTestId("view-advanced-toggle"));
      fireEvent.keyDown(await screen.findByRole("menuitem", { name: /^Filters/ }), { key: "ArrowRight" });
      const projectTrigger = await screen.findByRole("menuitem", { name: /^Project/ });
      expect(projectTrigger.textContent).toContain("win-repo");
      expect(projectTrigger.textContent).not.toContain("C:\\Users\\dev");
    } finally {
      prefs.setPrefs({ sidebarProject: null });
    }
  });
});

describe("Sidebar View popover, Mark All as Read Undo toast, and row polish", () => {
  afterEach(async () => {
    const { clearMarkAllReadNotices } = await import("./SidebarTitlebar");
    act(() => clearMarkAllReadNotices());
    prefs.setPrefs({
      sidebarLayout: "simple",
      sidebarGroupBy: "project",
      sidebarLastActivity: "any",
      sidebarEnvironment: "all",
      sidebarShowAutomations: true,
      sidebarShowPlugins: true,
      sidebarSecondLine: true,
      sidebarAutoPin: false,
    });
  });

  it("opens a compact View popover by default and expands Advanced flyouts on click", async () => {
    await boot([session("s1", "/repos/web", new Date().toISOString())]);
    mount();
    fireEvent.click(screen.getByTestId("sidebar-filter"));
    const popover = await screen.findByTestId("sidebar-view-popover");
    const collapsedItems = [...popover.querySelectorAll('[role^="menuitem"]')].map((el) => el.textContent?.trim());
    expect(collapsedItems).toEqual(["Group byProject", "Sort byLast response", "Archived only", "Second line", "Select sessions", "Advanced"]);

    fireEvent.click(within(popover).getByTestId("view-advanced-toggle"));
    const expandedItems = [...popover.querySelectorAll('[role^="menuitem"]')].map((el) => el.textContent?.trim());
    expect(expandedItems).toEqual([
      "Group byProject",
      "Sort byLast response",
      "Archived only",
      "Second line",
      "Select sessions",
      "Advanced",
      "Filters",
      "Pin automatically",
      "Mark all as read",
    ]);

    fireEvent.keyDown(within(popover).getByRole("menuitem", { name: /^Group by/ }), { key: "ArrowRight" });
    expect(await screen.findByRole("menuitemradio", { name: "Repo" })).toBeTruthy();
    expect(screen.getByRole("menuitemradio", { name: "Environment" })).toBeTruthy();
    expect(screen.getByRole("menuitemradio", { name: "Status" })).toBeTruthy();
    expect(screen.getByRole("menuitemradio", { name: "None" })).toBeTruthy();
  });

  it("marks all unread conversations as read and restores them via the Undo toast", async () => {
    const unreadState = new Map<string, boolean>([["u1", true], ["u2", true]]);
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args?: unknown) => {
      if (command === "set_tabs_unread") {
        const { tabs, unread } = args as { tabs: { sessionId: string; tabId: string }[]; unread: boolean };
        for (const { sessionId } of tabs) unreadState.set(sessionId, unread);
        sessions = sessions.map((entry) => ({ ...entry, tabs: entry.tabs.map((tab) => tabs.some((target) => target.sessionId === entry.id && target.tabId === tab.id) ? { ...tab, markedUnread: unread } : tab) }));
        return sessions.filter((entry) => tabs.some((target) => target.sessionId === entry.id));
      }
      return base(command, args);
    });
    const now = new Date().toISOString();
    const mkUnread = (id: string) => ({
      ...session(id, "/repos/web", now, { branch: `feat/${id}` }),
      tabs: [{ id: `${id}-tab`, title: `Talk ${id}`, harness: "claude", model: "", permissionMode: "auto", status: "idle" as const, markedUnread: true, created: now, modified: now }],
    });
    await boot([mkUnread("u1"), mkUnread("u2"), session("read", "/repos/web", now, { branch: "main" })]);
    mount();

    fireEvent.click(screen.getByTestId("sidebar-filter"));
    fireEvent.click(await screen.findByTestId("view-advanced-toggle"));
    await act(async () => {
      fireEvent.click(await screen.findByRole("menuitem", { name: "Mark all as read" }));
    });

    const toast = await screen.findByTestId("mark-all-read-toast");
    expect(toast.textContent).toContain("Marked 2 conversations as read");
    expect(unreadState.get("u1")).toBe(false);
    expect(unreadState.get("u2")).toBe(false);
    expect(mocks.invoke.mock.calls.filter(([command]) => command === "set_tabs_unread")).toEqual([["set_tabs_unread", { tabs: [{ sessionId: "u1", tabId: "u1-tab" }, { sessionId: "u2", tabId: "u2-tab" }], unread: false }]]);

    await act(async () => {
      fireEvent.click(within(toast).getByRole("button", { name: "Undo" }));
    });
    await waitFor(() => expect(screen.queryByTestId("mark-all-read-toast")).toBeNull());
    expect(unreadState.get("u1")).toBe(true);
    expect(unreadState.get("u2")).toBe(true);
    expect(mocks.invoke.mock.calls.filter(([command]) => command === "set_tabs_unread")).toHaveLength(2);
  });

  it("shows second lines, PR decorations, per-project Show N More, and Meta quick-jump badges", async () => {
    const now = Date.now();
    const at = (mins: number) => new Date(now - mins * 60_000).toISOString();
    const nine = Array.from({ length: 9 }, (_, i) =>
      session(`s${i + 1}`, "/repos/web", at(i + 1), {
        branch: `feat/branch-${i + 1}`,
        worktreeName: `wt-${i + 1}`,
        rowStatus: i === 0
          ? {
              tabs: [],
              branch: "feat/branch-1",
              branchStatus: {
                branch: "feat/branch-1",
                checked: true,
                headMatches: true,
                pr: { number: 42, state: "MERGED", draft: false, mergeable: "UNKNOWN", mergeStateStatus: "CLEAN", checks: "pass", inMergeQueue: false },
              },
            }
          : undefined,
      }),
    );
    await boot(nine);
    act(() => store.selectSession(null));
    mount();

    // Collapses > 6 rows into Show 3 more, and expands on click.
    const web = screen.getByRole("group", { name: "web" });
    expect(web.querySelectorAll("[data-row-sessions]").length).toBe(6);
    const showMore = within(web).getByTestId("project-show-more");
    expect(showMore.textContent).toBe("Show 3 more");

    // The second line names the branch and the pull request, so the row needs no icon for it.
    expect(within(web).getAllByTestId("row-second-line")[0].textContent).toBe("wt-1 · PR #42 merged");
    expect(within(web).queryByTestId("row-pr-decoration")).toBeNull();

    // Off, every row is one line again and the pull request is a small icon with its words in the tooltip.
    act(() => prefs.setPrefs({ sidebarSecondLine: false }));
    expect(within(web).queryByTestId("row-second-line")).toBeNull();
    expect(within(web).getByTestId("row-pr-decoration").getAttribute("data-pr-state")).toBe("merged");
    act(() => prefs.setPrefs({ sidebarSecondLine: true }));

    // Holding primary modifier displays quick-jump badges 1..6 (and clears on release).
    const { isMac } = await import("@/lib/platform");
    act(() => { fireEvent.keyDown(window, { key: isMac ? "Meta" : "Control", metaKey: isMac, ctrlKey: !isMac }); });
    const badges = within(web).getAllByTestId("quick-jump-badge").map((el) => el.textContent);
    expect(badges).toEqual([1, 2, 3, 4, 5, 6].map((n) => `${isMac ? "⌘" : "Ctrl+"}${n}`));

    // Pressing Mod+1 and Mod+2 jumps directly to the matching sidebar sessions.
    act(() => { fireEvent.keyDown(window, { key: "1", code: "Digit1", metaKey: isMac, ctrlKey: !isMac }); });
    expect(store.getSessionStore().selectedSessionId).toBe("s1");
    act(() => { fireEvent.keyDown(window, { key: "2", code: "Digit2", metaKey: isMac, ctrlKey: !isMac }); });
    expect(store.getSessionStore().selectedSessionId).toBe("s2");

    act(() => { fireEvent.keyUp(window, { key: isMac ? "Meta" : "Control", metaKey: false, ctrlKey: false }); });
    expect(within(web).queryByTestId("quick-jump-badge")).toBeNull();

    // Clicking Show 3 more reveals all 9 rows and assigns shortcuts 1..9 to all revealed rows.
    fireEvent.click(showMore);
    expect(web.querySelectorAll("[data-row-sessions]").length).toBe(9);
    expect(within(web).queryByTestId("project-show-more")).toBeNull();
    act(() => { fireEvent.keyDown(window, { key: isMac ? "Meta" : "Control", metaKey: isMac, ctrlKey: !isMac }); });
    expect(within(web).getAllByTestId("quick-jump-badge").map((el) => el.textContent)).toEqual(
      [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => `${isMac ? "⌘" : "Ctrl+"}${n}`),
    );
    act(() => { fireEvent.keyUp(window, { key: isMac ? "Meta" : "Control", metaKey: false, ctrlKey: false }); });
  });

  it("keeps a project's list folded when an older session is opened, and shows only that one below the first six", async () => {
    // A project of its own: another test unfolds "web", and that is remembered.
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args?: unknown) =>
      command === "list_projects" ? { projects: [{ path: "/repos/long", name: "long", kind: "git" }], lastSelected: null } : base(command, args));
    const now = Date.now();
    await boot(Array.from({ length: 12 }, (_, i) => session(`s${i + 1}`, "/repos/long", new Date(now - (i + 1) * 60_000).toISOString(), { branch: `feat/branch-${i + 1}` })));
    act(() => store.selectSession(null));
    mount();
    const group = screen.getByRole("group", { name: "long" });
    const rows = () => [...group.querySelectorAll("[data-row-sessions]")].map((row) => row.getAttribute("data-row-sessions"));
    expect(rows()).toEqual(["s1", "s2", "s3", "s4", "s5", "s6"]);
    act(() => store.selectSession("s10"));
    expect(rows()).toEqual(["s1", "s2", "s3", "s4", "s5", "s6", "s10"]);
    expect(within(group).getByTestId("project-show-more").textContent).toBe("Show 5 more");
    // The shortcuts count the rows on screen: the seventh is the open session's.
    const { isMac } = await import("@/lib/platform");
    act(() => store.selectSession("s2"));
    act(() => store.selectSession("s10"));
    act(() => { fireEvent.keyDown(window, { key: isMac ? "Meta" : "Control", metaKey: isMac, ctrlKey: !isMac }); });
    expect(within(group).getAllByTestId("quick-jump-badge")).toHaveLength(7);
    act(() => { fireEvent.keyUp(window, { key: isMac ? "Meta" : "Control", metaKey: false, ctrlKey: false }); });
    // Back at one of the first six, the older row is folded away again.
    act(() => store.selectSession("s2"));
    expect(rows()).toHaveLength(6);
  });

  it("re-sorts merged Repo groups by last response descending and reassigns shortcuts when grouping changes", async () => {
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args?: unknown) => {
      if (command === "list_projects") {
        return {
          projects: [
            { path: "/repos/one/app", name: "app", kind: "git", color: "blue" },
            { path: "/repos/two/app", name: "app", kind: "git", color: "green" },
          ],
          lastSelected: null,
        };
      }
      return base(command, args);
    });
    const t = (hour: number) => `2026-11-10T${String(hour).padStart(2, "0")}:00:00Z`;
    await boot([
      session("a-old", "/repos/one/app", t(1), { lastMessageAt: t(2), branch: "b1" }),
      session("a-new", "/repos/one/app", t(3), { lastMessageAt: t(8), branch: "b2" }),
      session("b-mid", "/repos/two/app", t(2), { lastMessageAt: t(5), branch: "b3" }),
    ]);
    act(() => prefs.setPrefs({ sidebarLayout: "simple", sidebarGroupBy: "repo", sidebarSort: "updated" }));
    mount();
    const list = screen.getByTestId("conversation-list");
    expect([...list.querySelectorAll("[data-row-sessions]")].map((el) => el.getAttribute("data-row-sessions"))).toEqual([
      "a-new",
      "b-mid",
      "a-old",
    ]);

    const { isMac } = await import("@/lib/platform");
    const mod = isMac ? "⌘" : "Ctrl+";
    act(() => { fireEvent.keyDown(window, { key: isMac ? "Meta" : "Control", metaKey: isMac, ctrlKey: !isMac }); });
    const badgePairs = () =>
      [...screen.getByTestId("conversation-list").querySelectorAll("[data-row-sessions]")].map((el) => [
        el.getAttribute("data-row-sessions"),
        el.querySelector('[data-testid="quick-jump-badge"]')?.textContent ?? null,
      ]);
    expect(badgePairs()).toEqual([
      ["a-new", `${mod}1`],
      ["b-mid", `${mod}2`],
      ["a-old", `${mod}3`],
    ]);
    // Next and Previous session go down the same list, a folded project's sessions in their place.
    const { stepVisibleSession } = await import("@/lib/sessionNavigation");
    const steps = (count: number) => Array.from({ length: count }, () => {
      act(() => stepVisibleSession(1));
      return store.getSessionStore().selectedSessionId;
    });
    act(() => store.selectSession("a-new"));
    expect(steps(3)).toEqual(["b-mid", "a-old", "a-new"]);

    // Switching back to Project grouping reassigns shortcuts to match Project order.
    act(() => prefs.setPrefs({ sidebarLayout: "simple", sidebarGroupBy: "project" }));
    expect(badgePairs()).toEqual([
      ["a-new", `${mod}1`],
      ["a-old", `${mod}2`],
      ["b-mid", `${mod}3`],
    ]);
    act(() => prefs.setPrefs({ sidebarSections: { ...prefs.getPrefs().sidebarSections, "project:/repos/one/app": "collapsed" } }));
    expect(steps(3)).toEqual(["a-old", "b-mid", "a-new"]);
    act(() => { fireEvent.keyUp(window, { key: isMac ? "Meta" : "Control", metaKey: false, ctrlKey: false }); });
  });

  /** Read the account again, as the app does after a sign-in or a sign-out. */
  const account = async (state: "signed-in" | "signed-out") => {
    const { refreshAccount } = await import("@/lib/account");
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args?: unknown) => command === "account_status" ? { state, identity: null, expiresAt: null, lastError: null } : base(command, args));
    await act(refreshAccount);
  };

  it("leaves the link out of Copy while signed out, since a session is shared from an account", async () => {
    await account("signed-out");
    await boot([session("s1", "/repos/web", new Date().toISOString(), { branch: "feat/one" })]);
    mount();
    fireEvent.contextMenu(screen.getByRole("button", { name: "feat/one, Talk s1" }));
    fireEvent.keyDown(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Copy" }), { key: "ArrowRight" });
    expect(await screen.findByRole("menuitem", { name: "Session ID" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Link" })).toBeNull();
  });

  it("offers Stop on a session at work, and copies what names it from one submenu", async () => {
    await account("signed-in");
    const now = new Date().toISOString();
    const active = {
      ...session("run1", "/repos/web", now, { branch: "feat/active" }),
      tabs: [{ id: "run1-tab", title: "Active Run", harness: "claude", model: "", permissionMode: "auto", status: "in_progress" as const, created: now, modified: now }],
    };
    await boot([active]);
    mount();
    fireEvent.contextMenu(screen.getByRole("button", { name: "feat/active, Active Run" }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: "Stop" })).toBeTruthy();
    // Pinning the project is in the project's own menu.
    expect(within(menu).queryByRole("menuitem", { name: /project/i })).toBeNull();
    fireEvent.keyDown(within(menu).getByRole("menuitem", { name: "Copy" }), { key: "ArrowRight" });
    expect(await screen.findByRole("menuitem", { name: "Session ID" })).toBeTruthy();
    expect(within(screen.getAllByRole("menu").at(-1)!).getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["Link", "Name", "Branch name", "Folder path", "Project name", "Session ID"]);
  });
});

describe("Wave 2: Bots multi-session tree and plugin filter isolation (SuperDesign 45.01 / 45.05)", () => {
  afterEach(async () => {
    const botStore = await import("@/lib/bots");
    const botsPage = await import("@/lib/botsPage");
    const experimental = await import("@/lib/experimentalSettings");
    botStore.resetBotsForTests();
    botsPage.resetBotsPageForTests();
    experimental.resetExperimentalSettingsForTests();
    prefs.setPrefs({ sidebarSections: {} });
  });

  it("shows Bots destination and expandable per-bot session tree with the marks of any session row, where each chat came from, hover +, and Setup menu", async () => {
    const botStore = await import("@/lib/bots");
    const botsPage = await import("@/lib/botsPage");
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

    const now = new Date().toISOString();
    const atlas = { id: "b1", slug: "atlas", name: "Atlas", roleTitle: "CTO", roleTemplateId: "cto", harness: "claude", model: "", access: "full", runsOn: "thisMac", reportsTo: "owner", worksIn: ["personal"], created: now, modified: now };
    const iris = { id: "b2", slug: "iris", name: "Iris", roleTitle: "UX designer", roleTemplateId: "ux-designer", harness: "claude", model: "", access: "full", runsOn: "thisMac", reportsTo: "owner", worksIn: ["personal"], created: now, modified: now };
    const createdChat = session("atlas-new", "/bots/b1", now, { title: "New Atlas chat", bot: { id: "b1" } });

    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args?: unknown) => {
      if (command === "bot_list") return { revision: 1, bots: [atlas, iris], unreadable: 0 };
      if (command === "bot_new_chat") return createdChat;
      return base(command, args);
    });

    await boot([
      session("proj-1", "/repos/web", now, { branch: "main" }),
      { ...session("atlas-home", "/bots/b1", now, { title: "Home chat", bot: { id: "b1", home: true } }), tabs: [{ id: "t1", title: "Home chat", harness: "claude", model: "", permissionMode: "auto", status: "idle" as const, created: now, modified: now }] },
      { ...session("atlas-slack", "/bots/b1", now, { title: "Deploy flake", bot: { id: "b1" }, botChannel: { kind: "slack", label: "#eng-ops", url: "https://slack.example/eng-ops" } }), tabs: [{ id: "t2", title: "Deploy flake", harness: "claude", model: "", permissionMode: "auto", status: "in_progress" as const, created: now, modified: now }] },
      { ...session("atlas-ask", "/bots/b1", now, { title: "PR #42 check", bot: { id: "b1" }, botChannel: { kind: "github", label: "acme/app#42", url: "https://github.com/acme/app/pull/42" } }), tabs: [{ id: "t3", title: "PR #42 check", harness: "claude", model: "", permissionMode: "auto", status: "waiting" as const, created: now, modified: now }] },
      { ...session("atlas-duty", "/bots/b1", now, { title: "Nightly audit", bot: { id: "b1" }, botDuty: { id: "d1" } }), tabs: [{ id: "t4", title: "Nightly audit", harness: "claude", model: "", permissionMode: "auto", status: "completed" as const, created: now, modified: now }] },
      { ...session("iris-home", "/bots/b2", now, { title: "Home chat", bot: { id: "b2", home: true } }), tabs: [{ id: "t5", title: "Home chat", harness: "claude", model: "", permissionMode: "auto", status: "idle" as const, created: now, modified: now }] },
    ]);
    await act(async () => botStore.bootBots());
    mount();

    // Bots is shown once in the sidebar section above Projects, not duplicated in top Destinations.
    const destinations = screen.getByRole("toolbar", { name: "Destinations" });
    expect(within(destinations).queryByRole("button", { name: /^Bots/ })).toBeNull();
    const botsSection = screen.getByTestId("bots-sidebar-section");

    // A bot's chats are listed under Bots, never duplicated under Projects.
    const projectGroup = screen.getByRole("group", { name: "web" });
    expect(within(projectGroup).queryByText("Deploy flake")).toBeNull();
    expect(within(projectGroup).getByText("Talk proj-1")).toBeTruthy();

    // Atlas auto-expands because it has active (waiting / in_progress) sessions; Iris starts collapsed.
    const atlasGroup = within(botsSection).getByRole("group", { name: "Atlas" });
    const irisGroup = within(botsSection).getByRole("group", { name: "Iris" });
    const rowsUnder = (group: HTMLElement) => new Map([...group.querySelectorAll<HTMLElement>("[data-testid=bot-sessions] [data-row-place]")].map((row) => [row.querySelector("[data-row-title]")!.textContent!, row]));
    const rows = rowsUnder(atlasGroup);
    // The home chat first; a duty's finished run waits behind one line.
    expect([...rows.keys()]).toEqual(["Home chat", "PR #42 check", "Deploy flake"]);
    expect(within(atlasGroup).getByTestId("bot-quiet-runs").textContent).toBe("1 earlier duty run");
    expect(rowsUnder(irisGroup).size).toBe(0);

    // The one row of every session: its agent's mark, its status, one line, its own menu and Archive (none for the home chat).
    for (const row of rows.values()) expect(within(row).getByTestId("provider-icon-stack").dataset.providers).toBe("claude");
    expect(within(rows.get("PR #42 check")!).getByTestId("row-status-pill").dataset.statusTone).toBe("waiting");
    expect(within(rows.get("Deploy flake")!).getByTestId("row-status-dot").dataset.statusTone).toBe("working");
    expect(within(rows.get("Deploy flake")!).getByRole("button", { name: "Archive Deploy flake" })).toBeTruthy();
    expect(within(rows.get("Home chat")!).queryByRole("button", { name: "Archive Home chat" })).toBeNull();
    // Where the chat came from is a quiet mark on that line, and read out with the row's status.
    expect(within(rows.get("PR #42 check")!).getByTestId("bot-session-source").dataset.source).toBe("github");
    expect(within(rows.get("Deploy flake")!).getByRole("button", { name: "Deploy flake", description: /Slack · #eng-ops/ })).toBeTruthy();
    expect(within(rows.get("Home chat")!).queryByTestId("bot-session-source")).toBeNull();

    // The line of duty runs opens and is remembered.
    fireEvent.click(within(atlasGroup).getByTestId("bot-quiet-runs"));
    expect([...rowsUnder(atlasGroup).keys()]).toContain("Nightly audit");
    expect(prefs.getPrefs().sidebarSections["bot-runs:b1"]).toBe("expanded");

    // Clicking a chat selects that exact session.
    fireEvent.click(within(atlasGroup).getByRole("button", { name: "Deploy flake" }));
    expect(store.getSessionStore().selectedSessionId).toBe("atlas-slack");

    // Expanding Iris is remembered.
    fireEvent.click(within(irisGroup).getByTestId("bot-fold"));
    expect(rowsUnder(irisGroup).size).toBe(1);
    expect(prefs.getPrefs().sidebarSections["bot:b2"]).toBe("expanded");

    // Hover + button starts a new chat with Atlas and selects it.
    await act(async () => {
      fireEvent.click(within(atlasGroup).getByTestId("bot-row-new-chat"));
    });
    expect(store.getSessionStore().selectedSessionId).toBe("atlas-new");

    // Right-click Setup opens BotView with inspector on "setup".
    fireEvent.contextMenu(within(atlasGroup).getByTestId("bot-row"));
    const menu = await screen.findByTestId("bot-row-menu");
    fireEvent.click(within(menu).getByTestId("bot-row-setup"));
    expect(botsPage.getBotInspectorRequest()).toMatchObject({ botId: "b1", tab: "setup" });
    // The bot's page opens on the chat of its that was open.
    expect(store.getSessionStore().selectedSessionId).toBe("atlas-new");
  });

  it("renders New Bot and Skip actions when 0 bots exist, and Skip hides the Bots menu", async () => {
    const botStore = await import("@/lib/bots");
    const botsSidebar = await import("@/components/bots/BotsSidebarSection");
    const experimental = await import("@/lib/experimentalSettings");
    botsSidebar.resetBotsSidebarSkipForTests();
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
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args?: unknown) =>
      command === "bot_list" ? { revision: 0, bots: [], unreadable: 0 } : base(command, args),
    );
    await boot([]);
    await act(async () => botStore.bootBots());
    mount();

    const section = screen.getByTestId("bots-sidebar-section");
    expect(within(section).getByTestId("bots-sidebar-empty-hire").textContent).toBe("New bot");
    fireEvent.click(within(section).getByTestId("bots-sidebar-skip"));
    expect(screen.queryByTestId("bots-sidebar-section")).toBeNull();
    botsSidebar.resetBotsSidebarSkipForTests();
  });

  it("never hides bot sessions when sidebarShowPlugins is turned off", async () => {
    const { passesSidebarViewFilters } = await import("./SidebarTitlebar");
    const now = new Date().toISOString();
    const botChat = session("b-chat", "/bots/b1", now, { bot: { id: "b1", home: true } });
    const botStarted = session("b-started", "/repos/web", now, { botStarted: { id: "b1" } });
    const filterPrefs = { sidebarLastActivity: "any" as const, sidebarShowAutomations: true, sidebarShowPlugins: false };
    expect(passesSidebarViewFilters(botChat, filterPrefs, null)).toBe(true);
    expect(passesSidebarViewFilters(botStarted, filterPrefs, null)).toBe(true);
  });
});

// Exercise the shipped rail, shared row checkboxes and confirmations in each desktop layout.
describe.each(["simple", "list", "status"] as const)("explicit bulk session selection in %s", (sidebarLayout) => {
  beforeEach(async () => {
    selection.clearPicked();
    store.setShowArchived(false);
    prefs.setPrefs({ sidebarLayout, sidebarSections: {}, sidebarProject: null, sidebarEnvironment: "local", sidebarLastActivity: "any", sidebarShowAutomations: true, sidebarShowPlugins: true, sidebarGroupBy: sidebarLayout === "simple" ? "project" : sidebarLayout === "status" ? "status" : "none" });
    (await import("@/lib/sidebarFilter")).setSidebarFilter("all");
    const dialog = await import("@/lib/confirm");
    vi.mocked(dialog.confirmInApp).mockReset().mockResolvedValue(true);
    vi.mocked(dialog.chooseInApp).mockReset();
  });
  const now = () => new Date().toISOString();
  const start = () => act(() => startPicking());
  const bar = () => screen.getByTestId("sidebar-bulk-bar");
  const all = () => fireEvent.click(within(bar()).getByRole("button", { name: "Select all shown" }));
  const deletes = () => mocks.invoke.mock.calls.filter(([command]) => command === "delete_session").map(([, args]) => (args as { sessionId: string }).sessionId);

  it("offers checkboxes without modifier keys, archives selected rows, then selects and restores archived rows", async () => {
    await boot([session("a", chatsPath, now()), session("b", chatsPath, now()), session("old", chatsPath, now(), { archived: true })]);
    mount();
    start();
    expect(bar().textContent).toContain("0 conversations selected");
    expect(within(bar()).getByRole("button", { name: /^Archive$/ }).hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Talk a" }));
    expect(store.getSessions().selectedSessionId).toBeNull();
    expect((screen.getByRole("checkbox", { name: "Select Talk a" }) as HTMLInputElement).checked).toBe(true);
    all();
    expect(selection.getPickedSessions().slice().sort()).toEqual(["a", "b"]);
    await act(async () => fireEvent.click(within(bar()).getByRole("button", { name: "Archive" })));
    expect(mocks.invoke).toHaveBeenCalledWith("set_sessions_archived", { sessionIds: ["a", "b"], archived: true });
    expect(screen.queryByTestId("sidebar-bulk-bar")).toBeNull();
    fireEvent.click(screen.getByTestId("sidebar-archived-entry"));
    start();
    all();
    expect(selection.getPickedSessions().slice().sort()).toEqual(["a", "b", "old"]);
    await act(async () => fireEvent.click(within(bar()).getByRole("button", { name: "Restore" })));
    expect(mocks.invoke).toHaveBeenCalledWith("set_sessions_archived", { sessionIds: ["a", "b", "old"], archived: false });
    expect(screen.queryByTestId("sidebar-archived-view")).toBeNull();
    expect(screen.queryByRole("button", { name: "Select all shown" })).toBeNull();
  });

  it("drops hidden active and archived-search choices before any bulk action", async () => {
    await boot([session("live", chatsPath, now()), session("old-a", chatsPath, now(), { archived: true }), session("old-b", chatsPath, now(), { archived: true })]);
    mount();
    start();
    all();
    fireEvent.click(screen.getByTestId("sidebar-archived-entry"));
    await waitFor(() => expect(selection.getPickedSessions()).toEqual([]));
    all();
    fireEvent.change(screen.getByRole("searchbox", { name: "Filter archived sessions" }), { target: { value: "old-a" } });
    await waitFor(() => expect(selection.getPickedSessions()).toEqual(["old-a"]));
    await act(async () => fireEvent.click(within(bar()).getByRole("button", { name: /Delete/ })));
    expect(deletes()).toEqual(["old-a"]);
  });

  it("retains failed deletions for retry and never offers workspace deletion even with one selected", async () => {
    await boot([session("a", chatsPath, now()), session("b", "/repos/web", now(), { branch: "feature", worktreeName: "feature", cwd: "/repos/web/.raccoon/worktrees/feature" })]);
    let fails = true;
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args?: unknown) => {
      if (command === "delete_session" && (args as { sessionId: string }).sessionId === "b" && fails) throw new Error("runtime busy");
      return base(command, args);
    });
    mount();
    start();
    all();
    await act(async () => fireEvent.click(within(bar()).getByRole("button", { name: /Delete/ })));
    expect(deletes()).toEqual(["a", "b"]);
    expect(selection.getPickedSessions()).toEqual(["b"]);
    expect(within(bar()).getByRole("alert").textContent).toContain("1 deleted. 1 failed");
    expect(within(bar()).getByRole("alert").textContent).toContain("runtime busy");
    fails = false;
    await act(async () => fireEvent.click(within(bar()).getByRole("button", { name: /Delete/ })));
    expect(deletes()).toEqual(["a", "b", "b"]);
    const dialog = await import("@/lib/confirm");
    expect(dialog.chooseInApp).not.toHaveBeenCalled();
    expect(mocks.invoke.mock.calls.some(([command]) => /remove_workspace|sole_workspace/.test(command))).toBe(false);
    expect(screen.queryByTestId("sidebar-bulk-bar")).toBeNull();
  });

  it("keeps the selection on archive failure and on single-item delete cancellation", async () => {
    await boot([session("a", chatsPath, now())]);
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args?: unknown) => {
      if (command === "set_sessions_archived") throw new Error("index locked");
      return base(command, args);
    });
    const dialog = await import("@/lib/confirm");
    vi.mocked(dialog.confirmInApp).mockResolvedValue(false);
    mount();
    start();
    all();
    await act(async () => fireEvent.click(within(bar()).getByRole("button", { name: "Archive" })));
    expect(selection.getPickedSessions()).toEqual(["a"]);
    expect(within(bar()).getByRole("alert").textContent).toContain("index locked");
    await act(async () => fireEvent.click(within(bar()).getByRole("button", { name: /Delete/ })));
    expect(selection.getPickedSessions()).toEqual(["a"]);
    expect(deletes()).toEqual([]);
    fireEvent.click(within(bar()).getByRole("button", { name: "Done" }));
    expect(screen.queryByRole("checkbox", { name: "Select Talk a" })).toBeNull();
  });

  it("invalidates a pending confirmation when selection is cancelled or the rail unmounts", async () => {
    await boot([session("a", chatsPath, now()), session("b", chatsPath, now())]);
    const dialog = await import("@/lib/confirm");
    let answer!: (yes: boolean) => void;
    vi.mocked(dialog.confirmInApp).mockImplementation(() => new Promise<boolean>((resolve) => { answer = resolve; }));
    const view = mount();
    start();
    all();
    fireEvent.click(within(bar()).getByRole("button", { name: /Delete/ }));
    await waitFor(() => expect(answer).toBeTypeOf("function"));
    fireEvent.click(within(bar()).getByRole("button", { name: "Cancel remaining" }));
    await act(async () => answer(true));
    expect(deletes()).toEqual([]);
    start();
    all();
    answer = undefined as unknown as typeof answer;
    fireEvent.click(within(bar()).getByRole("button", { name: /Delete/ }));
    await waitFor(() => expect(answer).toBeTypeOf("function"));
    view.unmount();
    await act(async () => answer(true));
    expect(deletes()).toEqual([]);
    expect(selection.getPickedSessions()).toEqual([]);
  });
});

it("prunes selections when their project collapses, and can leave empty Select mode with Escape", async () => {
  store.setShowArchived(false);
  prefs.setPrefs({ sidebarLayout: "simple", sidebarGroupBy: "project", sidebarEnvironment: "local", sidebarSections: {}, sidebarProject: null });
  await boot([session("visible", "/repos/web", new Date().toISOString(), { branch: "main" })]);
  mount();
  act(() => startPicking());
  fireEvent.click(screen.getByRole("checkbox", { name: "Select Talk visible" }));
  fireEvent.click(screen.getByRole("button", { name: "Collapse web" }));
  await waitFor(() => expect(selection.getPickedSessions()).toEqual([]));
  expect(screen.getByRole("toolbar", { name: "0 conversations selected" })).toBeTruthy();
  fireEvent.keyDown(screen.getByRole("button", { name: "web" }), { key: "Escape" });
  expect(screen.queryByTestId("sidebar-bulk-bar")).toBeNull();
});

it("names quick-chat scratch files in the real bulk flow and cancels stale archived selections", async () => {
  store.setShowArchived(false);
  prefs.setPrefs({ sidebarLayout: "list", sidebarGroupBy: "none", sidebarEnvironment: "local", sidebarSections: {}, sidebarProject: null });
  await boot([session("q", "/scratch/q", new Date().toISOString(), { kind: "quick", archived: true }), session("old", chatsPath, new Date().toISOString(), { archived: true })]);
  const base = mocks.invoke.getMockImplementation()!;
  mocks.invoke.mockImplementation(async (command: string, args?: unknown) => command === "quick_chat_scratch" ? { path: "/scratch/q", files: 4, more: false, inUse: true } : base(command, args));
  const dialog = await import("@/lib/confirm");
  let answer!: (yes: boolean) => void;
  vi.mocked(dialog.confirmInApp).mockReset().mockImplementation(() => new Promise<boolean>((resolve) => { answer = resolve; }));
  mount();
  fireEvent.click(screen.getByTestId("sidebar-archived-entry"));
  act(() => startPicking());
  fireEvent.click(screen.getByRole("button", { name: "Select all shown" }));
  fireEvent.click(within(screen.getByTestId("sidebar-bulk-bar")).getByRole("button", { name: /Delete/ }));
  await waitFor(() => expect(answer).toBeTypeOf("function"));
  expect(vi.mocked(dialog.confirmInApp).mock.calls[0][0]).toMatchObject({ action: "Delete 2 and files", body: expect.stringContaining("holds 4 files") });
  expect(vi.mocked(dialog.confirmInApp).mock.calls[0][0].body).toContain("/scratch/q");
  fireEvent.change(screen.getByRole("searchbox", { name: "Filter archived sessions" }), { target: { value: "Talk old" } });
  await waitFor(() => expect(selection.getPickedSessions()).toEqual(["old"]));
  await act(async () => answer(true));
  expect(mocks.invoke.mock.calls.some(([command]) => command === "delete_session")).toBe(false);
});

it("folds a project's archived conversations away out of reach instead of unmounting them", async () => {
  const { ArchivedSessions } = await import("./SessionSidebar");
  render(<ul><ArchivedSessions id="fold-check" count={1} opened={false}><li><button type="button">Talk kept</button></li></ArchivedSessions></ul>);
  const toggle = screen.getByRole("button", { name: /^Archived \(1\)/ });
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByRole("button", { name: "Talk kept" })).toBeNull();
  expect(screen.getByRole("button", { name: "Talk kept", hidden: true }).closest("[inert][aria-hidden='true']")).not.toBeNull();
  fireEvent.click(toggle);
  expect(screen.getByRole("button", { name: "Talk kept" })).toBeTruthy();
});
