import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/icons", () => new Proxy({}, { has: () => true, get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : (props: Record<string, unknown>) => <svg {...props} />) }));
import { TooltipProvider } from "@/components/ui/tooltip";
import type { AccountStatus, CloudWorkspaceListItem } from "@/lib/api";
import type { Project, SessionEntry } from "@/types/session";

// The cloud organizations in the chat-first sidebar: a section per
// organization after the local projects, its cloud projects folding to their
// sessions, drawn and worked like the local projects. Looking never wakes a
// workspace.

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), status: null as unknown as AccountStatus, resume: vi.fn(), workspaceConnection: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke, convertFileSrc: (path: string) => path }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => undefined) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ ask: vi.fn(), open: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: vi.fn() }));
vi.mock("./AppShell", () => ({ TITLEBAR_INSET: 78 }));
vi.mock("@/components/account/AccountSidebarEntry", () => ({ AccountSidebarEntry: () => null }));
vi.mock("@/lib/automations", () => ({ useAutomationStore: () => ({ automations: [] }), getAutomationStore: () => ({ automations: [], runs: {}, loaded: true }), subscribeAutomationStore: () => () => undefined, loadAutomationRuns: vi.fn() }));
vi.mock("@/lib/api", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...original,
    api: { ...original.api, cloudWorkspaceResume: mocks.resume, cloudWorkspaces: vi.fn(), cloudCatalogLoad: vi.fn(), cloudCatalogSave: vi.fn(), cloudAgentPurgeWorkspace: vi.fn() },
    workspaceConnection: mocks.workspaceConnection,
    closeWorkspaceConnection: vi.fn(),
  };
});
vi.mock("@/lib/account", () => ({
  useAccount: () => ({ status: mocks.status, ready: true, busy: false }),
  getAccount: () => ({ status: mocks.status, ready: true, busy: false }),
  subscribeAccount: () => () => undefined,
  refreshAccount: vi.fn(),
}));

const { ProjectRail } = await import("./ProjectRail");
const store = await import("@/lib/sessions");
const prefs = await import("@/lib/prefs");
const catalog = await import("@/lib/cloudCatalog");
const { resetCloudSessions } = await import("@/lib/cloudSessions");
const { resetCloudDashboard } = await import("@/lib/cloudDashboard");

const ORG = "org-a";
const OTHER = "org-b";
const acmeApi = { identity: "github.com/acme/api", fullName: "acme/api", cloneUrl: "https://github.com/acme/api.git", primary: true };
const betaSite = { identity: "github.com/beta/site", fullName: "beta/site", cloneUrl: "https://github.com/beta/site.git", primary: true };
const chatsPath = "/store/Chats";
const projects: Project[] = [{ path: "/repos/web", name: "web", kind: "git" }];
const local: SessionEntry = {
  id: "here", projectPath: "/repos/web", cwd: "/repos/web", title: "Session here", created: "2026-10-01T00:00:00.000Z", modified: "2026-10-01T00:00:00.000Z", pinned: false, archived: false, worktreeRemoved: false, activeTab: "here-tab",
  tabs: [{ id: "here-tab", title: "Talk here", harness: "claude", model: "", permissionMode: "auto", status: "idle", created: "", modified: "" }],
};

function item(id: string, orgId: string, fields: Record<string, unknown> = {}): CloudWorkspaceListItem {
  return {
    workspace: { id, orgId, name: id, provider: "box", state: "ready", accessMode: "organization", createdAt: 1, updatedAt: 10, releaseDisposition: null, repositories: [acmeApi], ...fields },
    latestOperation: null,
  } as CloudWorkspaceListItem;
}
const session = (id: string, title: string, status: string, fields: Record<string, unknown> = {}) => ({
  id, projectPath: "/workspace", cwd: "/workspace", title, created: "2026-09-30T10:00:00.000Z", modified: "2026-09-30T11:00:00.000Z", archived: false, pinned: false,
  tabs: [{ id: `${id}-tab`, harness: "claude", title: null, model: "opus", permissionMode: "default", status, created: "2026-09-30T10:00:00.000Z", modified: "2026-09-30T10:00:00.000Z" }],
  ...fields,
});

beforeEach(async () => {
  prefs.setPrefs({ sidebarLayout: "simple", sidebarSort: "updated", sidebarProject: null, sidebarFilters: {}, sidebarSections: {}, hiddenOrganizations: [], organizationDisplay: "all", selectedOrganization: null, cloudPinned: {}, cloudProjects: {}, cloudBlankProjects: {} });
  mocks.status = {
    state: "signed-in",
    identity: { name: "A", email: "a@example.com", organization: "Acme", organizationId: ORG },
    expiresAt: null,
    lastError: null,
    context: { scope: "s", revision: "s:1" },
    multiOrg: true,
    organizations: [
      { id: ORG, name: "Acme", role: "admin", isPersonal: false, cloud: { enabled: true, flags: {} } },
      { id: OTHER, name: "Beta", role: "member", isPersonal: false, cloud: { enabled: true, flags: {} } },
    ],
  } as AccountStatus;
  mocks.resume.mockReset();
  mocks.workspaceConnection.mockReset();
  mocks.invoke.mockReset().mockImplementation(async (command: string) => {
    if (command === "list_projects") return { projects, lastSelected: null };
    if (command === "list_sessions") return [local];
    if (command === "list_harnesses") return [];
    if (command === "chats_dir") return chatsPath;
    if (command === "list_workspaces") return [{ path: "/repos/web", name: "web", branch: "main", head: "abc", isMain: true, managed: false, uncommitted: 0, additions: 0, deletions: 0, unpushed: 0, ahead: 0, behind: 0 }];
    if (command === "cloud_agent_cache_load") return { tabs: {} };
    if (command === "cloud_agent_outbox" || command === "cloud_agent_checkpoints" || command === "session_summaries") return [];
    return undefined;
  });
  await act(async () => {
    await store.bootSessions();
    await store.refreshEverything();
    store.selectSession(null);
    store.setShowArchived(false);
    // Acme: two workspaces of one repository and a blank project; Beta: one workspace.
    await catalog.ingestCloudList({ workspaces: [item("ws-1", ORG), item("ws-2", ORG), item("image-only", ORG, { repositories: [] })], quota: { used: 3, limit: 5 } }, ORG);
    await catalog.ingestCloudList({ workspaces: [item("ws-b", OTHER, { repositories: [betaSite] })], quota: { used: 1, limit: 5 } }, OTHER);
  });
  catalog.cacheCloudSessions(ORG, "ws-1", [session("s1", "Fix login redirect", "idle", { branch: "terminalx/fix-login" })] as never, ["session/2"]);
  catalog.cacheCloudSessions(ORG, "ws-2", [session("s2", "Add tests", "in_progress")] as never, ["session/2"]);
  catalog.cacheCloudSessions(OTHER, "ws-b", [session("sb", "Landing page copy", "completed", { branch: "feature/landing" })] as never, ["session/2"]);
});
afterEach(() => {
  cleanup();
  catalog.resetCloudCatalog();
  resetCloudSessions();
  resetCloudDashboard();
});

const mount = () => render(<TooltipProvider><ProjectRail onHide={() => {}} onOpenSettings={() => {}} onOpenAccount={() => {}} onOpenHome={() => {}} onNewSession={() => {}} onOpenIssues={() => {}} onOpenAgents={() => {}} onOpenAutomations={() => {}} onOpenSkills={() => {}} onSearch={() => {}} /></TooltipProvider>);
const orgSection = (orgId: string) => screen.getAllByTestId("cloud-org-list").find((section) => section.getAttribute("data-org") === orgId)!;

describe("cloud organizations in the sidebar", () => {
  it.each([
    ["the server counts the waking one", 2],
    ["the server has not counted it yet", 1],
  ])("counts a waking VM as starting, never as running (%s)", async (_name, used) => {
    const waking = item("ws-2", ORG, { state: "suspended" });
    waking.latestOperation = { id: "op", workspaceId: "ws-2", type: "create", action: "resume", state: "running", stage: "connecting-relay", createdAt: Date.now() } as never;
    await act(async () => {
      await catalog.ingestCloudList({ workspaces: [item("ws-1", ORG), waking, item("ws-3", ORG, { state: "suspended" })], quota: { used, limit: 5, running: { used, limit: 5 } } }, ORG);
    });
    mount();
    expect(within(orgSection(ORG)).getByTestId("cloud-org-quota").textContent).toBe("1 running ·  1 starting");
  });

  it.each([5, null])("describes organization usage and reveals it on keyboard focus (limit: %s)", async (limit) => {
    await act(async () => {
      await catalog.ingestCloudList({ workspaces: [], quota: { used: 3, limit: 5, running: { used: 3, limit }, total: { used: 4, limit: 10 } } }, ORG);
    });
    mount();
    const description = `${limit === null ? "3" : "3 of 5"} cloud VMs running · 4 of 10 VMs in all, stopped ones included`;
    const fold = within(orgSection(ORG)).getByRole("button", { name: "Acme", description });
    expect(fold.tabIndex).toBe(0);
    expect(fold.querySelector("button, [tabindex]")).toBeNull();
    expect(screen.queryByRole("tooltip")).toBeNull();
    act(() => fold.focus());
    expect(document.activeElement).toBe(fold);
    expect((await screen.findByRole("tooltip")).textContent).toBe(description);
    fireEvent.keyDown(fold, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
    expect(within(orgSection(ORG)).getByRole("button", { name: "Acme", description })).toBe(fold);
    expect(mocks.resume).not.toHaveBeenCalled();
    expect(mocks.workspaceConnection).not.toHaveBeenCalled();
  });

  it("gives a section's heading and its tooltip the same name when organizations share one", () => {
    mocks.status = { ...mocks.status, organizations: mocks.status.organizations!.map((org) => ({ ...org, name: "Demo", slug: org.id === ORG ? "demo" : "demo-2" })) } as AccountStatus;
    mount();
    for (const [id, name] of [[ORG, "Demo · demo"], [OTHER, "Demo · demo-2"]]) {
      expect(within(orgSection(id)).getByRole("button", { name })).toBeTruthy();
      expect(within(orgSection(id)).getByTitle(name)).toBeTruthy();
    }
  });

  it("keeps cloud status groups and actions isolated from local custom ordering", async () => {
    prefs.setPrefs({ sidebarLayout: "status", sidebarSort: "custom" });
    await act(async () => {
      catalog.cacheCloudSessions(ORG, "ws-1", [session("s1", "Fix login redirect", "waiting")] as never, ["session/2"]);
    });
    mount();
    const org = orgSection(ORG);
    expect(within(org).getByRole("button", { name: "Needs attention 1" })).toBeTruthy();
    expect(within(org).queryByRole("button", { name: /Reorder/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Reorder Talk here" })).toBeTruthy();
    const cloud = within(org).getByRole("button", { name: /^Fix login redirect/ });
    cloud.focus();
    fireEvent.keyDown(cloud, { key: " ", code: "Space" });
    fireEvent.keyDown(document, { key: "ArrowDown", code: "ArrowDown" });
    fireEvent.keyDown(document, { key: " ", code: "Space" });
    fireEvent.click(within(org).getByRole("button", { name: "Needs attention 1" }));
    expect(within(org).queryByRole("button", { name: /^Fix login redirect/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Reorder Talk here" })).toBeTruthy();
    expect(mocks.invoke.mock.calls.some(([command]) => command === "set_sidebar_order" || command === "set_session_status")).toBe(false);
    expect(mocks.resume).not.toHaveBeenCalled();
  });

  it.each([false, true])("retains a selected session outside the project filter without including its workspace peers (archived: %s)", async (archived) => {
    await act(async () => {
      catalog.cacheCloudSessions(ORG, "ws-1", [session("s1", "Fix login redirect", "idle", { archived })] as never, ["session/2"]);
      store.selectCloudSession(`cloud:${ORG}:ws-1:s1`);
      prefs.setPrefs({ sidebarProject: `cloud:${OTHER}:github.com/beta/site` });
    });
    mount();
    expect(await screen.findByRole("button", { name: /^Fix login redirect/ })).toBeTruthy();
    expect(await screen.findByRole("button", { name: /^Landing page copy/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Add tests/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "main, Talk here" })).toBeNull();
  });

  it.each([false, true])("shows matching archived cloud sessions with a project filter (active session selected: %s)", async (selected) => {
    await act(async () => {
      catalog.cacheCloudSessions(ORG, "ws-1", [
        ...(selected ? [session("s1", "Fix login redirect", "idle")] : []),
        session("archived", "Archived review", "idle", { archived: true }),
      ] as never, ["session/2"]);
      catalog.cacheCloudSessions(ORG, "ws-2", [], ["session/2"]);
      if (selected) store.selectCloudSession(`cloud:${ORG}:ws-1:s1`);
      prefs.setPrefs({ sidebarProject: `cloud:${ORG}:github.com/acme/api` });
      store.setShowArchived(true);
    });
    mount();
    expect(await screen.findByRole("button", { name: /^Archived review/ })).toBeTruthy();
    if (selected) expect(screen.getByRole("button", { name: /^Fix login redirect/ })).toBeTruthy();
    expect(screen.queryByTestId("sidebar-filter-empty")).toBeNull();
  });

  it("filters archived workspaces by project while keeping them hidden for Needs you", async () => {
    await act(async () => {
      await catalog.ingestCloudList({ workspaces: [
        item("archive-api", ORG, { state: "archived", archivedAt: 1 }),
        item("archive-site", ORG, { state: "archived", archivedAt: 1, repositories: [betaSite] }),
      ], quota: { used: 2, limit: 5 } }, ORG);
      prefs.setPrefs({ sidebarProject: `cloud:${ORG}:github.com/acme/api` });
    });
    mount();
    const archive = await screen.findByTestId("cloud-node-archived");
    await act(async () => { fireEvent.click(within(archive).getByRole("button", { name: "Archived VMs (1)" })); });
    expect(within(archive).getByText("archive-api")).toBeTruthy();
    expect(within(archive).queryByText("archive-site")).toBeNull();
    await act(async () => { prefs.setPrefs({ sidebarFilters: { "a@example.com": "needs" } }); });
    expect(screen.queryByTestId("cloud-node-archived")).toBeNull();
  });

  it("lists each organization after Local, its cloud projects folding to their sessions, in both layouts", async () => {
    mount();
    const list = screen.getByTestId("conversation-list");
    // Local first, then the organizations by name, as sections like the local one.
    const headings = within(list).getAllByRole("button", { name: /^(Local|Acme|Beta)$/ }).map((button) => button.getAttribute("aria-label"));
    expect(headings).toEqual(["Local", "Acme", "Beta"]);
    expect(within(list).queryByRole("button", { name: "Projects" })).toBeNull();
    const acme = orgSection(ORG);
    // When viewer ownership is unresolved, omit empty built-in sections ("—" / "No workspaces yet") above fallback projects.
    expect(within(acme).getAllByRole("group").map((group) => group.getAttribute("aria-label"))).toEqual(["acme/api", "image-only"]);
    expect(within(acme).queryByText("—")).toBeNull();
    expect(within(acme).queryByText("No VMs yet")).toBeNull();
    expect(within(acme).queryByText("No shared VMs")).toBeNull();
    const api = within(acme).getByRole("group", { name: "acme/api" });
    expect(within(api).queryAllByTestId("cloud-workspace-group")).toHaveLength(0);
    const fix = within(api).getByRole("button", { name: /^Fix login redirect/ });
    // The mark leads, the row ends in its PR number or its time, and its branch stands on the second line.
    expect(fix.querySelector("[data-session-status]")).toBeTruthy();
    expect(fix.querySelector("[data-row-meta]")).toBeTruthy();
    expect(within(fix).getByTestId("row-second-line").textContent).toContain("terminalx/fix-login");
    expect(within(api).getByRole("button", { name: /^Add tests/ })).toBeTruthy();
    // Beta's one workspace lists its sessions directly under the project.
    const beta = orgSection(OTHER);
    expect(within(beta).queryAllByTestId("cloud-workspace-group")).toHaveLength(0);
    expect(within(within(beta).getByRole("group", { name: "beta/site" })).getByRole("button", { name: /^Landing page copy/ })).toBeTruthy();
    // Nothing was woken or connected to draw this.
    expect(mocks.resume).not.toHaveBeenCalled();
    expect(mocks.workspaceConnection).not.toHaveBeenCalled();
    cleanup();

    prefs.setPrefs({ sidebarLayout: "list" });
    mount();
    expect(screen.getAllByTestId("cloud-org-list").map((section) => section.getAttribute("data-org"))).toEqual([ORG, OTHER]);
  });

  it("keeps a cloud ticket that ended today after its workspace is gone, under its own organization, and wakes nothing for it", async () => {
    const { api } = await import("@/lib/api");
    const { TICKET_EVENT } = await import("@terminalx/portable/ticketRuns");
    // Another day at noon: what the tests before this one were told is old by then, and midnight is far.
    const noon = new Date();
    noon.setDate(noon.getDate() + 1);
    noon.setHours(12, 0, 0, 0);
    vi.useFakeTimers({ toFake: ["Date"], now: noon });
    const issue = { number: 42, title: "Add a search box to the catalog", url: "https://github.com/acme/api/issues/42" };
    const run = { id: "run-1", state: "completed", phase: "merged", issue, pr: { number: 43, url: "https://github.com/acme/api/pull/43" }, workspaceId: "ws-gone", sessionId: "s1", scheduledFor: Date.now() - 2, startedAt: Date.now() - 2, finishedAt: Date.now() - 1 };
    const row = { id: "tickets", state: "active", githubTrigger: { event: TICKET_EVENT } };
    const list = vi.spyOn(api, "cloudAutomations").mockImplementation(async (_workspace, org) => ({ schedules: org === OTHER ? [] : [row] }) as never);
    const one = vi.spyOn(api, "cloudAutomation").mockResolvedValue({ runs: [run] } as never);
    try {
      mount();
      const group = await within(orgSection(ORG)).findByRole("group", { name: "Finished today (1)" });
      expect(within(group).getByRole("button", { name: /^#42 Add a search box to the catalog, Merged, .*opens pull request #43$/ })).toBeTruthy();
      expect(within(orgSection(OTHER)).queryByTestId("cloud-finished-tickets")).toBeNull();
      expect(mocks.resume).not.toHaveBeenCalled();
      expect(mocks.workspaceConnection).not.toHaveBeenCalled();
    } finally {
      list.mockRestore();
      one.mockRestore();
      vi.useRealTimers();
    }
  });

  it("opens a session on click, starts one from a project's + for an admin only, and folds a project", async () => {
    mount();
    const api = within(orgSection(ORG)).getByRole("group", { name: "acme/api" });
    await act(async () => { fireEvent.click(within(api).getByRole("button", { name: /^Fix login redirect/ })); });
    expect(store.getSessionStore().selectedSessionId).toBe(`cloud:${ORG}:ws-1:s1`);
    expect(within(api).getByRole("button", { name: /^Fix login redirect/ }).getAttribute("aria-current")).toBe("true");
    // + on a project: the new-session form in that project. A member's project has no +.
    await act(async () => { fireEvent.click(within(api).getByRole("button", { name: "New session in acme/api" })); });
    expect(store.getSessionStore().cloudSessionPreset?.projectKey).toBe(`cloud:${ORG}:github.com/acme/api`);
    expect(within(orgSection(OTHER)).queryByRole("button", { name: /^New session in/ })).toBeNull();
    // Folding hides the sessions and is remembered with the other sidebar folds.
    await act(async () => { fireEvent.click(within(api).getByRole("button", { name: "Collapse acme/api" })); });
    expect(within(api).getByTestId("cloud-project-sessions").getAttribute("aria-hidden")).toBe("true");
    expect(prefs.getPrefs().sidebarSections[`cloud-project:cloud:${ORG}:github.com/acme/api`]).toBe("collapsed");
    expect(mocks.resume).not.toHaveBeenCalled();
    expect(mocks.workspaceConnection).not.toHaveBeenCalled();
  });

  it("narrows local and cloud alike from the View menu's Unread / Needs you, and leads back to everything", async () => {
    const { setSidebarFilter } = await import("@/lib/sidebarFilter");
    mount();
    expect(screen.getByRole("button", { name: "main, Talk here" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "View" }));
    fireEvent.click(screen.getByTestId("view-advanced-toggle"));
    fireEvent.keyDown(await screen.findByRole("menuitem", { name: "Filters" }), { key: "ArrowRight" });
    fireEvent.keyDown(await screen.findByRole("menuitem", { name: /^Show/ }), { key: "ArrowRight" });
    await act(async () => {
      fireEvent.click(await screen.findByRole("menuitemradio", { name: "Needs you" }));
      await Promise.resolve();
    });
    try {
      // Nothing local waits on a person, and nothing in either organization does.
      expect(screen.queryByRole("button", { name: "main, Talk here" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Local" })).toBeNull();
      expect(within(orgSection(ORG)).getByTestId("cloud-org-filtered-empty").textContent).toBe("Nothing needs you.");
      expect(screen.getByRole("button", { name: "View: showing Needs you" }).getAttribute("data-filter")).toBe("needs");
      const empty = screen.getByTestId("sidebar-filter-empty");
      expect(empty.textContent).toContain("Nothing needs you.");
      await act(async () => { fireEvent.click(within(empty).getByRole("button", { name: "Show all sessions" })); });
      expect(screen.getByRole("button", { name: "main, Talk here" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "View" })).toBeTruthy();
    } finally {
      act(() => setSidebarFilter("all"));
    }
    expect(mocks.resume).not.toHaveBeenCalled();
    expect(mocks.workspaceConnection).not.toHaveBeenCalled();
  });
});
