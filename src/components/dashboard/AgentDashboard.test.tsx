import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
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
import type { Bot } from "@/types/bots";
import type { SessionEntry } from "@/types/session";
import { DEFAULT_DASHBOARD_PREFERENCES, tableColumns } from "@terminalx/portable/dashboard";
import { setPrefs, getPrefs } from "@/lib/prefs";
import { AgentDashboard, computeOverviewPeople, hasHiddenWorkingAutomation } from "./AgentDashboard";
import { automationStaysInSight, bucketSessions, DONE_PAGE } from "@/lib/dashboard";
import { api, botsApi } from "@/lib/api";
import { bootBots, resetBotsForTests } from "@/lib/bots";
import { AppDestinations } from "@/components/layout/ProjectRail";

const state = vi.hoisted(() => ({
  sessions: [] as SessionEntry[],
  select: vi.fn(),
  summaries: vi.fn((_sessions: SessionEntry[], _enabled: boolean) => ({ get: () => undefined, loading: false })),
}));
vi.mock("@/components/layout/SessionSidebar", () => ({ SessionSidebar: () => null }));
vi.mock("@/components/layout/ChatListSidebar", () => ({ ChatListSidebar: () => null }));
vi.mock("@/lib/sessions", () => ({ useSessionStore: () => ({ sessions: state.sessions, loaded: true, projects: [], harnesses: [] }), selectSession: state.select, openNewSession: vi.fn(), openCloudVms: vi.fn() }));
vi.mock("@/lib/summaries", () => ({ useSessionSummaries: (sessions: SessionEntry[], enabled: boolean) => state.summaries(sessions, enabled) }));
vi.mock("@/lib/cloudDashboard", () => ({ useCloudDashboard: () => [], isCloudDashboardSession: () => false }));
vi.mock("@/lib/organizationVisibility", () => ({ useOrganizationVisibility: () => ({ visibleIds: new Set() }) }));
vi.mock("@/lib/dashboardPrs", () => ({ useDashboardPrs: () => new Map() }));
vi.mock("@/lib/cloudPeople", () => ({ usePeople: () => (id: string) => id, loadRosterIn: vi.fn(async () => []), userIdForEmail: () => null, initials: (name: string) => name.slice(0, 2).toUpperCase() }));
vi.mock("@/components/dashboard/AgentCard", () => ({
  AgentCard: ({ session }: { session: SessionEntry }) => <div>{session.title}</div>,
  AgentCardSkeleton: () => null,
}));
beforeEach(() => {
  // The board; the list, which the Overview opens on, has tests of its own (OverviewList.test.tsx).
  setPrefs({ dashboard: { ...DEFAULT_DASHBOARD_PREFERENCES, view: "board" } });
  state.sessions = [];
  state.select.mockClear();
  state.summaries.mockClear();
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); });

it("renders empty chats under Not started and moves a chat after its first message", () => {
  const at = "2026-11-05T12:00:00Z";
  const empty: SessionEntry = {
    id: "empty", kind: "quick", projectPath: "/scratch", cwd: "/scratch", worktreeRemoved: false,
    title: "Empty chat", created: at, modified: at, archived: false, pinned: false,
    tabs: [{ id: "tab", harness: "codex", model: "", permissionMode: "auto", status: "idle", created: at, modified: at }],
  };
  const read = { ...empty, id: "read", title: "Read chat", hasMessages: true };
  state.sessions = [empty, read];
  const view = render(<AgentDashboard />);
  const column = (name: string) => within(screen.getByRole("region", { name }));
  expect(column("Not started").getByText("Empty chat")).toBeDefined();
  expect(column("Done").queryByText("Empty chat")).toBeNull();
  expect(column("Done").getByText("Read chat")).toBeDefined();

  fireEvent.change(screen.getByRole("searchbox", { name: "Search sessions" }), { target: { value: "Empty" } });
  expect(column("Not started").getByText("Empty chat")).toBeDefined();
  expect(column("Done").queryByText("Read chat")).toBeNull();

  state.sessions = [{ ...empty, lastMessageAt: at }, read];
  view.rerender(<AgentDashboard />);
  expect(column("Not started").queryByText("Empty chat")).toBeNull();
  expect(column("Done").getByText("Empty chat")).toBeDefined();
});

const at = "2026-11-01T12:00:00Z";
function session(id: string, patch: Partial<SessionEntry> = {}): SessionEntry {
  return { id, title: id, projectPath: "/api", cwd: "/api", worktreeRemoved: false, created: at, modified: at, archived: false, pinned: false,
    tabs: [{ id: `${id}-tab`, harness: "codex", status: "in_progress", created: at, modified: at, model: "", permissionMode: "auto" }], ...patch };
}
const rowNames = () => within(screen.getByRole("table", { name: "Sessions" })).getAllByRole("row").slice(1).map((r) => r.querySelector("[data-session-title]")?.textContent);
const openMenu = (name: string | RegExp) => fireEvent.pointerDown(screen.getByRole("button", { name }), { button: 0, ctrlKey: false, pointerType: "mouse" });
const closeMenu = () => fireEvent.keyDown(screen.getAllByRole("menu").at(-1)!, { key: "Escape" });
/** Opens the one Filter button on one of its lines. */
async function openFilter(line: string) {
  openMenu(/^Filter/);
  fireEvent.click(await screen.findByRole("menuitem", { name: new RegExp(`^${line}`) }));
}
async function closeFilter() {
  closeMenu();
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
}

it("updates live cards and counts across team views, with waiting taking priority", () => {
  const first = session("First");
  const second = session("Second");
  state.sessions = [first, second];
  const view = render(<AgentDashboard />);
  const column = (name: string) => within(screen.getByRole("region", { name }));
  expect(column("Working").getByText("2")).toBeTruthy();
  expect(column("Working").getByText("First")).toBeTruthy();
  expect(column("Working").getByText("Second")).toBeTruthy();
  state.sessions = [{ ...first, tabs: [{ ...first.tabs[0], status: "completed" }] }, second];
  view.rerender(<AgentDashboard />);
  expect(column("Working").getByText("1")).toBeTruthy();
  expect(column("Done").getByText("First")).toBeTruthy();
  state.sessions = [{ ...first, tabs: [{ ...first.tabs[0], status: "in_progress" }, { ...first.tabs[0], id: "waiting", status: "waiting" }] }, second];
  view.rerender(<AgentDashboard />);
  expect(column("Needs you").getByText("First")).toBeTruthy();
  expect(column("Working").queryByText("First")).toBeNull();
  state.sessions = [first, second];
  view.rerender(<AgentDashboard />);
  expect(column("Working").getByText("2")).toBeTruthy();
  fireEvent.change(screen.getByRole("searchbox", { name: "Search sessions" }), { target: { value: "missing" } });
  expect(screen.getByText("No sessions match")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Show all sessions" }));
  expect(column("Working").getByText("2")).toBeTruthy();
});

it("keeps Overview rail counts and working dot in sync with the board during local background work", async () => {
  vi.useFakeTimers();
  const local = session("Local session");
  state.sessions = [{ ...local, tabs: [{ ...local.tabs[0], status: "completed" }] }];
  const fetch = vi.spyOn(api, "sessionRowStatuses").mockResolvedValue({ [local.id]: { tabs: [{ status: "completed", activity: null }] } });
  const open = vi.fn();
  const rail = <AppDestinations onOpenHome={open} onNewSession={open} onSearch={open} onOpenIssues={open} onOpenAgents={open} onOpenAutomations={open} />;
  const overview = render(<div>{rail}</div>);
  // Let the rail subscribe before opening the board, as it does elsewhere in the app.
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(fetch).toHaveBeenCalledWith([local.id]);
  overview.rerender(<div>{rail}<AgentDashboard /></div>);

  const expectActivity = (working: boolean) => {
    const activeColumn = within(screen.getByRole("region", { name: working ? "Working" : "Done" }));
    const emptyColumn = within(screen.getByRole("region", { name: working ? "Done" : "Working" }));
    expect(activeColumn.getByText(local.title)).toBeTruthy();
    expect(activeColumn.getByText("1")).toBeTruthy();
    expect(emptyColumn.queryByText(local.title)).toBeNull();
    const button = screen.getByRole("button", { name: `Overview, 0 needs you, ${working ? 1 : 0} working, ${working ? 0 : 1} done, 0 not started` });
    expect(Boolean(button.querySelector('[data-status-pinwheel="working"]'))).toBe(working);
  };
  expectActivity(false);
  fetch.mockResolvedValue({ [local.id]: { tabs: [{ status: "completed", activity: "background" }] } });
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  expectActivity(true);
  fetch.mockResolvedValue({ [local.id]: { tabs: [{ status: "completed", activity: null }] } });
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  expectActivity(false);
});

it("says so when an automation that works is hidden, and shows it from there", async () => {
  state.sessions = [session("Automated", { automation: { id: "auto", name: "Daily", runId: "run", runNumber: 1 } }), session("Mine")];
  render(<AgentDashboard />);
  const working = within(screen.getByRole("region", { name: "Working" }));
  expect(working.queryByText("Automated")).toBeNull();
  expect(screen.getByText(/An automation is working too/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Show automations" }));
  expect(working.getByText("Automated")).toBeTruthy();
  expect(screen.queryByText(/An automation is working too/)).toBeNull();
  // Shown, it is a filter that is on, and comes off as any other.
  fireEvent.click(screen.getByRole("button", { name: "Remove filter: With automations" }));
  expect(working.queryByText("Automated")).toBeNull();
});
it("shows an automation's session that waits for the reader while automations are hidden", async () => {
  const automation = { id: "auto", name: "Tickets", runId: "run", runNumber: 1 };
  const asking = session("#12 Add due dates", { automation });
  state.sessions = [{ ...asking, tabs: [{ ...asking.tabs[0], status: "waiting" }] }, session("Nightly digest", { automation })];
  render(<AgentDashboard />);
  expect(within(screen.getByRole("region", { name: "Needs you" })).getByText("#12 Add due dates")).toBeTruthy();
  expect(screen.queryByText("Nightly digest")).toBeNull();
  await openFilter("Automations");
  expect(screen.getAllByRole("menu").at(-1)!.textContent).toContain("one that needs you is shown");
});

async function showView(name: "List" | "Table" | "Board") {
  fireEvent.click(screen.getByRole("radio", { name }));
}

it("shows each row's own status in the Status column, never the board's bucket", async () => {
  const branchStatus = { branch: "feature", checked: true, headMatches: true, pr: { number: 7, state: "OPEN", draft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", checks: "FAILURE", inMergeQueue: false } };
  state.sessions = [
    session("Needs approval", { rowStatus: { tabs: [{ status: "waiting", activity: "needs_permission" }], branch: "feature", branchStatus } }),
    session("Failed build", { rowStatus: { tabs: [{ status: "idle" }], branch: "feature", branchStatus } }),
  ];
  render(<AgentDashboard />);
  await showView("Table");
  const table = within(screen.getByRole("table", { name: "Sessions" }));
  // One label for every kind of waiting; the tooltip says it is a permission. The PR number follows its state.
  expect(table.getByTitle(/permission to run a tool/).textContent).toBe("Needs approval");
  expect(table.getByText("Checks failing · PR #7")).toBeTruthy();
  // The bucket ("Working", "Done") is the board's; the table names the state itself.
  expect(table.queryByText("Working")).toBeNull();
  expect(table.queryByText("Done")).toBeNull();
  expect(rowNames()).toEqual(["Failed build", "Needs approval"]);
  fireEvent.click(table.getByRole("button", { name: "Status" }));
  expect(rowNames()).toEqual(["Needs approval", "Failed build"]);
});

it("names the bot of a bot's chat in the table, and keeps Quick chats for the others", async () => {
  const bots = [{ id: "b1", name: "Kestrel" }, { id: "b2", name: "Wren" }] as Bot[];
  vi.spyOn(botsApi, "list").mockResolvedValue({ revision: 1, bots, unreadable: 0 });
  await act(async () => { await bootBots(); });
  const quick = (id: string, patch: Partial<SessionEntry>) => session(id, { kind: "quick", projectPath: `/quick/${id}`, cwd: `/quick/${id}`, ...patch });
  const home = (id: string, bot: string) => quick(id, { title: "Home chat", cwd: `/bots/${bot}`, bot: { id: bot, home: true } });
  state.sessions = [home("a", "b1"), home("b", "b2"), home("c", "gone"), quick("d", { title: "A question" }), session("e", { title: "Started by a bot", botStarted: { id: "b1" } } as Partial<SessionEntry>)];
  render(<AgentDashboard />);
  await showView("Table");
  const table = screen.getByRole("table", { name: "Sessions" });
  const at = within(table).getAllByRole("columnheader").findIndex((cell) => cell.textContent?.startsWith("Project"));
  const cells = within(table).getAllByRole("row").slice(1).map((row) => `${row.querySelector("[data-session-title]")?.textContent}: ${row.querySelectorAll("td, th")[at]?.textContent}`);
  expect(cells.sort()).toEqual(["A question: Quick chats", "Home chat: Kestrel", "Home chat: Quick chats", "Home chat: Wren", "Started by a bot: api"]);
  resetBotsForTests();
});

it("keeps search and filters across views, hides automations and archives until asked, and clears filters", async () => {
  const automation = { id: "auto", name: "Daily", runId: "run", runNumber: 1 };
  state.sessions = [session("Fix live"), session("Fix archived", { archived: true, automation }), session("Fix nightly", { automation }), session("Other")];
  render(<AgentDashboard />);
  fireEvent.change(screen.getByRole("searchbox", { name: "Search sessions" }), { target: { value: "Fix" } });
  expect(screen.queryByText("Fix nightly")).toBeNull();
  await openFilter("Archived");
  fireEvent.click(await screen.findByRole("menuitemradio", { name: "Only these" }));
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  await openFilter("Automations");
  fireEvent.click(await screen.findByRole("menuitemradio", { name: "Only these" }));
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  expect(within(screen.getByRole("region", { name: "Archived" })).getByText("Fix archived")).toBeDefined();
  await showView("Table");
  expect(rowNames()).toEqual(["Fix archived"]);
  expect((screen.getByRole("searchbox", { name: "Search sessions" }) as HTMLInputElement).value).toBe("Fix");
  fireEvent.click(screen.getByRole("button", { name: "Remove filter: Only archived" }));
  expect(rowNames()).toEqual(["Fix nightly"]);
  await openFilter("Status");
  fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "Done" }));
  await closeFilter();
  expect(screen.getByText("No sessions match your search and filters.")).toBeDefined();
  // What is on is counted on the button and shown as a chip each.
  expect(screen.getAllByRole("button", { name: /^Remove filter: / }).map((chip) => chip.textContent)).toEqual(["Done", "Only automations"]);
  openMenu("Filter, 2 on");
  fireEvent.click(await screen.findByRole("menuitem", { name: "Clear filters" }));
  await waitFor(() => expect(screen.queryByText("No sessions match your search and filters.")).toBeNull());
  expect(screen.queryByRole("button", { name: /^Remove filter: / })).toBeNull();
  expect(rowNames()).toEqual(["Fix live"]);
});

it("lists a filter's choices under its line where the window has no room for a second menu", async () => {
  const width = window.innerWidth;
  window.innerWidth = 380;
  try {
    state.sessions = [session("Live")];
    render(<AgentDashboard />);
    await openFilter("Status");
    expect(screen.getAllByRole("menu")).toHaveLength(1);
    expect(screen.getByRole("menuitem", { name: /^Status/ }).getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(within(screen.getByRole("group", { name: "Status" })).getByRole("menuitemcheckbox", { name: "Done" }));
    await closeFilter();
    expect(screen.getByRole("button", { name: "Remove filter: Done" })).toBeDefined();
  } finally { window.innerWidth = width; }
});

// Where is offered only with a machine paired: MachineDashboard.test sorts and hides it.
it.each(tableColumns(false))("sorts and toggles the $label column", async ({ id, label, menu }) => {
  state.sessions = [session("Task 10"), session("Task 2")];
  setPrefs({ dashboard: { ...DEFAULT_DASHBOARD_PREFERENCES, hiddenColumns: [] } });
  render(<AgentDashboard />);
  await showView("Table");
  const table = within(screen.getByRole("table", { name: "Sessions" }));
  // Start another column so the first click is always ascending.
  fireEvent.click(table.getByRole("button", { name: id === "name" ? "Project" : "Session" }));
  fireEvent.click(table.getByRole("button", { name: label }));
  expect(table.getByRole("columnheader", { name: label }).getAttribute("aria-sort")).toBe("ascending");
  fireEvent.click(table.getByRole("button", { name: label }));
  expect(table.getByRole("columnheader", { name: label }).getAttribute("aria-sort")).toBe("descending");
  openMenu("Columns");
  if (id === "name") {
    // The session names the row: it is not offered to hide.
    await screen.findByRole("menuitemcheckbox", { name: "Project" });
    expect(screen.queryByRole("menuitemcheckbox", { name: "Session" })).toBeNull();
  } else {
    const checkbox = await screen.findByRole("menuitemcheckbox", { name: menu });
    fireEvent.click(checkbox);
    expect(table.queryByRole("columnheader", { name: label, hidden: true })).toBeNull();
    fireEvent.click(checkbox);
    expect(table.getByRole("columnheader", { name: label, hidden: true })).toBeDefined();
  }
  closeMenu();
}, 20_000);

it("shows the designed default columns, people and the toolbar", async () => {
  state.sessions = [session("Task")];
  render(<AgentDashboard />);
  expect(screen.queryByRole("heading", { name: "Agents" })).toBeNull();
  expect(screen.getByRole("heading", { name: "Overview" })).toBeDefined();
  // The sidebar has it, on every page: a second one here would be the same button twice.
  expect(screen.queryByRole("button", { name: /New session/ })).toBeNull();
  expect(screen.getByRole("searchbox", { name: "Search sessions" }).getAttribute("placeholder")).toBe("Search sessions");
  await showView("Table");
  const headers = within(screen.getByRole("table", { name: "Sessions" })).getAllByRole("columnheader").map((header) => header.textContent);
  // Where joins after Project only once a machine is paired (PRO-346).
  expect(headers).toEqual(["Session", "Status", "Project", "Branch", "Changes", "Agent", "Owner", "Active"]);
  expect(screen.getByRole("img", { name: "You" })).toBeDefined();
  fireEvent.keyDown(window, { key: "/" });
  expect(document.activeElement).toBe(screen.getByRole("searchbox", { name: "Search sessions" }));
});

it("remembers the view, sorting, hidden columns and density, preserving natural name order", async () => {
  state.sessions = [session("Task 10"), session("Task 2")];
  let view = render(<AgentDashboard />);
  await showView("Table");
  fireEvent.click(screen.getByRole("button", { name: "Session" }));
  expect(rowNames()).toEqual(["Task 2", "Task 10"]);
  fireEvent.click(screen.getByRole("button", { name: "Session" }));
  expect(rowNames()).toEqual(["Task 10", "Task 2"]);
  openMenu("Columns");
  fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "Branch" }));
  fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Compact rows" }));
  closeMenu();
  expect(screen.getByRole("row", { name: /Task 10/ }).style.height).toBe("36px");
  view.unmount();
  view = render(<AgentDashboard />);
  expect(rowNames()).toEqual(["Task 10", "Task 2"]);
  expect(screen.queryByRole("columnheader", { name: "Branch" })).toBeNull();
  expect(JSON.parse(localStorage.getItem("raccoon.prefs")!).dashboard).toEqual(getPrefs().dashboard);
}, 20_000);

it("moves and opens in sorted order, preserves selection after sorting, and leaves inputs and menus their keys", async () => {
  state.sessions = [session("Alpha"), session("Beta")];
  render(<AgentDashboard />);
  await showView("Table");
  fireEvent.keyDown(window, { key: "ArrowDown" });
  expect(screen.getByRole("row", { name: /Alpha/ }).getAttribute("data-focused")).toBe("true");
  expect(document.activeElement).toBe(screen.getByRole("row", { name: /Alpha/ }));
  fireEvent.keyDown(window, { key: "ArrowDown" });
  fireEvent.keyDown(window, { key: "Enter" });
  expect(state.select).toHaveBeenLastCalledWith("Beta");
  fireEvent.click(screen.getByRole("button", { name: "Session" }));
  fireEvent.click(screen.getByRole("button", { name: "Session" }));
  expect(screen.getByRole("row", { name: /Beta/ }).getAttribute("data-focused")).toBe("true");
  fireEvent.keyDown(window, { key: "ArrowDown" });
  fireEvent.keyDown(window, { key: "Enter" });
  expect(state.select).toHaveBeenLastCalledWith("Alpha");
  state.select.mockClear();
  fireEvent.keyDown(screen.getByRole("button", { name: "Session" }), { key: "Enter" });
  fireEvent.keyDown(screen.getByRole("searchbox", { name: "Search sessions" }), { key: "Enter" });
  openMenu("Columns");
  fireEvent.keyDown(await screen.findByRole("menu"), { key: "ArrowDown" });
  expect(state.select).not.toHaveBeenCalled();
  closeMenu();
  fireEvent.change(screen.getByRole("searchbox", { name: "Search sessions" }), { target: { value: "Beta" } });
  fireEvent.keyDown(window, { key: "Enter" });
  expect(state.select).not.toHaveBeenCalled(); // filtered-out cursor cannot open a different session
  fireEvent.keyDown(window, { key: "ArrowDown" });
  fireEvent.keyDown(window, { key: "Enter" });
  expect(state.select).toHaveBeenCalledWith("Beta");
});

import { ownerStorageKey, readOwners, teamPredicate } from "./TeamOverview";
import type { CloudCatalogState } from "@/lib/cloudCatalog";
it("keeps Mine, Shared, Following and current Active predicates over the identical visible dataset", () => {
  const catalog = { owner: "account", revision: "revision", loaded: true, viewerUserId: "me", notices: [], createMemory: {}, orgs: {
    org: { orgId: "org", source: "live", error: null, workspaces: [
      { workspace: { id: "mine", createdBy: "me", state: "ready" }, following: false },
      { workspace: { id: "shared", createdBy: "other", state: "ready", you: { role: "viewer" } }, following: true },
      { workspace: { id: "visible", createdBy: "other", state: "ready" }, following: false },
    ] },
  } } as unknown as CloudCatalogState;
  const rows = [{ id: "local", ownerId: "me" }, { id: "machine", kind: "machine" }, ...["mine", "shared", "visible"].map((workspaceId) => ({ id: workspaceId, orgId: "org", workspaceId }))];
  const active = (_org: string, id: string) => id === "shared";
  const ids = (view: Parameters<typeof teamPredicate>[1]) => rows.filter((row) => teamPredicate(row, view, catalog, active)).map((row) => row.id);
  expect(ids("everyone")).toEqual(["local", "machine", "mine", "shared", "visible"]);
  expect(ids("mine")).toEqual(["local", "machine", "mine"]);
  expect(ids("shared")).toEqual(["shared"]);
  expect(ids("following")).toEqual(["shared"]);
  expect(ids("active")).toEqual(["shared"]);
  // Running compute alone never becomes active human presence or a fabricated share.
  expect(teamPredicate(rows[3]!, "active", catalog, () => false)).toBe(false);
  catalog.orgs.org!.error = "presence_unavailable";
  expect(ids("active")).toEqual([]); expect(ids("following")).toEqual([]);
});
it("isolates this Mac's multi-person By preference by account and organization", () => {
  const a = ownerStorageKey("account-a", "org");
  localStorage.setItem(a, JSON.stringify(["alice", "bob", "alice"]));
  expect(readOwners(a)).toEqual(["alice", "bob"]);
  expect(readOwners(ownerStorageKey("account-b", "org"))).toEqual([]);
  expect(readOwners(ownerStorageKey("account-a", "other-org"))).toEqual([]);
  localStorage.setItem(a, "[]"); expect(readOwners(a)).toEqual([]);
  localStorage.removeItem(a);
});

it("keeps the legacy owner preference when presence is held", () => {
  setPrefs({ dashboard: { ...DEFAULT_DASHBOARD_PREFERENCES, view: "table", owners: ["another-account"] } });
  state.sessions = [session("Local task")];
  render(<AgentDashboard />);
  expect(screen.queryByText("Local task")).toBeNull();
  // Said, and undone where it is said: nothing else would tell why the page is empty.
  fireEvent.click(screen.getByRole("button", { name: "Remove filter: By 1 person" }));
  expect(screen.getByText("Local task")).toBeTruthy();
  expect(getPrefs().dashboard.owners).toEqual([]);
});

it.each(["list", "board", "table"] as const)("leaves the arrows and Enter to the sidebar while it has the focus, over the %s", (view) => {
  setPrefs({ dashboard: { ...DEFAULT_DASHBOARD_PREFERENCES, view } });
  state.sessions = [session("Alpha"), session("Beta")];
  render(<><AppDestinations onOpenHome={vi.fn()} onNewSession={vi.fn()} onSearch={vi.fn()} onOpenIssues={vi.fn()} onOpenAgents={vi.fn()} onOpenAutomations={vi.fn()} /><AgentDashboard /></>);
  const overview = screen.getByRole("button", { name: /^Overview/ });
  const pages = [...overview.closest("[role=toolbar]")!.querySelectorAll("button")];
  overview.focus();
  fireEvent.keyDown(overview, { key: "ArrowDown" });
  expect(document.activeElement).toBe(pages[pages.indexOf(overview as HTMLButtonElement) + 1]);
  fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
  expect(document.activeElement).toBe(overview);

  // With the focus nowhere, the page has the arrows as before.
  overview.blur();
  fireEvent.keyDown(window, { key: "ArrowDown" });
  if (view !== "board") expect(screen.getByTestId("overview").contains(document.activeElement)).toBe(true);
  fireEvent.keyDown(window, { key: "ArrowDown" });

  // A row of the sidebar's own list opens itself on Enter, not the session the page has marked.
  const row = document.createElement("div");
  row.tabIndex = 0;
  document.body.append(row);
  try {
    row.focus();
    fireEvent.keyDown(row, { key: "Enter" });
    expect(state.select).not.toHaveBeenCalled();
  } finally {
    row.remove();
  }
});

it("yields its keys to an open dialog", () => {
  state.sessions = [session("Alpha"), session("Beta")];
  render(<AgentDashboard />);

  const dialog = document.createElement("div");
  dialog.setAttribute("role", "dialog");
  document.body.appendChild(dialog);
  try {
    fireEvent.keyDown(window, { key: "ArrowDown" });
    fireEvent.keyDown(window, { key: "Enter" });
    expect(state.select).not.toHaveBeenCalled();
  } finally {
    dialog.remove();
  }
});

it("moves a session with its Autopilot run through the columns, the rail's counts and the table alike", async () => {
  const { upsertPipeline } = await import("@/lib/issuePipeline");
  const finished = session("Roles table", { id: "author" });
  state.sessions = [{ ...finished, tabs: [{ ...finished.tabs[0], status: "completed" }] }, session("Plain chat")];
  const open = vi.fn();
  render(<div><AppDestinations onOpenHome={open} onNewSession={open} onSearch={open} onOpenIssues={open} onOpenAgents={open} onOpenAutomations={open} /><AgentDashboard /></div>);
  const run = (patch: object) => act(() => upsertPipeline({
    id: "p1", projectPath: "/api", issue: null, branch: "roles", author: { sessionId: "author", tabId: "t" }, autoMerge: false, stopped: false, stage: "merge", state: "working", round: 1, maxRounds: 3,
    pr: { number: 433, url: "https://github.com/orchard/api/pull/433", base: "main" }, securityAreas: [], events: [], created: at, modified: at, ...patch }));
  const COLUMNS = ["Needs you", "Working", "Done", "Not started"];
  const agree = (column: string) => {
    expect(within(screen.getByRole("region", { name: column })).getByText("Roles table")).toBeTruthy();
    const counts = COLUMNS.map((name) => `${screen.getByRole("region", { name }).hasAttribute("data-empty") ? 0 : screen.getByRole("region", { name }).querySelector("header span:last-child")!.textContent} ${name.toLowerCase()}`);
    expect(screen.getByRole("button", { name: `Overview, ${counts.join(", ")}` })).toBeTruthy();
  };
  agree("Done");
  run({});
  agree("Working");
  run({ state: "readyToMerge" });
  agree("Needs you");
  await showView("Table");
  const table = within(screen.getByRole("table", { name: "Sessions" }));
  expect(table.getByText("Ready to merge · PR #433")).toBeTruthy();
  fireEvent.click(table.getByRole("button", { name: "Status" }));
  expect(rowNames()).toEqual(["Roles table", "Plain chat"]);
  await showView("Board");
  run({ state: "merged" });
  agree("Done");
});

it("matches bucketSessions(everywhere).working.some(...) identically for hasHiddenWorkingAutomation across session states", () => {
  const auto = { id: "auto", name: "Daily", runId: "run", runNumber: 1 };
  const cases: { name: string; sessions: SessionEntry[] }[] = [
    { name: "empty", sessions: [] },
    { name: "non-automation working", sessions: [session("plain")] },
    { name: "working automation", sessions: [session("auto-work", { automation: auto })] },
    { name: "waiting automation stays in sight", sessions: [session("auto-wait", { automation: auto, tabs: [{ ...session("x").tabs[0], status: "waiting" }] })] },
    { name: "working + waiting tab is in needs, not working", sessions: [session("auto-both", { automation: auto, tabs: [{ ...session("x").tabs[0], status: "in_progress" }, { ...session("x").tabs[0], id: "w", status: "waiting" }] })] },
    { name: "idle automation", sessions: [session("auto-idle", { automation: auto, tabs: [{ ...session("x").tabs[0], status: "idle" }] })] },
    { name: "completed automation", sessions: [session("auto-done", { automation: auto, tabs: [{ ...session("x").tabs[0], status: "completed" }] })] },
    { name: "background activity automation is working", sessions: [session("auto-bg", { automation: auto, tabs: [{ ...session("x").tabs[0], status: "completed" }], rowStatus: { tabs: [{ status: "completed", activity: "background" }] } })] },
    { name: "archived working automation", sessions: [session("auto-arch", { automation: auto, archived: true })] },
    { name: "tabless automation", sessions: [session("auto-empty", { automation: auto, tabs: [] })] },
    { name: "working automation with Autopilot pipeline working stays in sight", sessions: [{ ...session("auto-pipe-work", { automation: auto }), pipeline: { group: "working" } } as SessionEntry] },
    { name: "working automation with Autopilot pipeline needs is hidden while tab runs", sessions: [{ ...session("auto-pipe-needs", { automation: auto }), pipeline: { group: "needs" } } as SessionEntry] },
    { name: "mixed list with one hidden working automation among many", sessions: [session("plain"), session("auto-idle", { automation: auto, tabs: [{ ...session("x").tabs[0], status: "idle" }] }), session("auto-arch", { automation: auto, archived: true }), session("auto-live", { automation: auto })] },
  ];
  for (const { name, sessions: input } of cases) {
    const expected = bucketSessions(input).working.some((item) => !!item.automation && !automationStaysInSight(item));
    expect(hasHiddenWorkingAutomation(input), name).toBe(expected);
  }
});

it("computes overview people in a single pass with exact parity for archived owners, timestamps, and working flags", () => {
  const rows = [
    { ...session("s1", { modified: "2026-11-01T10:00:00Z", lastMessageAt: "2026-11-01T12:00:00Z", tabs: [{ ...session("x").tabs[0], status: "idle" }] }), ownerId: "bob" },
    { ...session("s2", { modified: "2026-11-02T09:00:00Z", tabs: [{ ...session("x").tabs[0], status: "in_progress" }] }), ownerId: "bob" },
    { ...session("s3", { modified: "2026-11-05T09:00:00Z", archived: true }), ownerId: "archived-only" },
    { ...session("s4", { modified: "2026-11-03T09:00:00Z", tabs: [{ ...session("x").tabs[0], status: "idle" }] }), ownerId: "me" },
    { ...session("s5", { modified: "2026-11-04T09:00:00Z", tabs: [{ ...session("x").tabs[0], status: "idle" }] }), ownerId: "ignored" },
  ];
  const cloudOwners = new Map([["s5", { userId: "alice" }]]);
  const owners = new Map([["me", "You"], ["bob", "Bob"], ["alice", "Alice"], ["archived-only", "Zoe"]]);
  const result = computeOverviewPeople(rows, cloudOwners, owners, undefined, "me");
  expect(result).toEqual([
    { id: "me", name: "You", you: true, activeAt: "2026-11-03T09:00:00Z", working: false },
    { id: "alice", name: "Alice", you: false, activeAt: "2026-11-04T09:00:00Z", working: false },
    { id: "bob", name: "Bob", you: false, activeAt: "2026-11-02T09:00:00Z", working: true },
    { id: "archived-only", name: "Zoe", you: false, activeAt: null, working: false },
  ]);
});

it("scopes useSessionSummaries to rendered rows in board, list, and table views and updates on search or pagination", async () => {
  const old = "2026-01-01T12:00:00Z";
  const doneSessions = Array.from({ length: DONE_PAGE + 30 }, (_, index) =>
    session(`done-${String(index).padStart(3, "0")}`, {
      modified: new Date(Date.parse(old) + index * 60_000).toISOString(),
      lastMessageAt: new Date(Date.parse(old) + index * 60_000).toISOString(),
      hasMessages: true,
      tabs: [{ ...session("x").tabs[0], status: "idle" }],
    }),
  );
  const workingOne = session("working-live");
  state.sessions = [workingOne, ...doneSessions];

  render(<AgentDashboard />);
  // Board view paginates Done to DONE_PAGE, so summaries only request working + visible Done page.
  const boardCall = state.summaries.mock.calls.at(-1)!;
  expect(boardCall[0]).toHaveLength(1 + DONE_PAGE);
  expect(boardCall[1]).toBe(true);

  // Clicking "Show 30 more" expands the visible board page and includes the newly visible rows.
  fireEvent.click(screen.getByRole("button", { name: "Show 30 more" }));
  expect(state.summaries.mock.calls.at(-1)![0]).toHaveLength(1 + DONE_PAGE + 30);

  // Searching narrows summaries to the matching visible session only.
  fireEvent.change(screen.getByRole("searchbox", { name: "Search sessions" }), { target: { value: "done-000" } });
  expect(state.summaries.mock.calls.at(-1)![0].map((item: SessionEntry) => item.id)).toEqual(["done-000"]);
  fireEvent.change(screen.getByRole("searchbox", { name: "Search sessions" }), { target: { value: "" } });

  // List view excludes quiet Earlier (old idle) rows and requests only active/review rows.
  await showView("List");
  const listCall = state.summaries.mock.calls.at(-1)!;
  expect(listCall[0].map((item: SessionEntry) => item.id)).toEqual(["working-live"]);
  expect(listCall[1]).toBe(true);

  // Table view displays no summaries at all.
  await showView("Table");
  const tableCall = state.summaries.mock.calls.at(-1)!;
  expect(tableCall[0]).toEqual([]);
  expect(tableCall[1]).toBe(false);
});
