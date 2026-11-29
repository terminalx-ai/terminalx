import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
import { DEFAULT_DASHBOARD_PREFERENCES } from "@terminalx/portable/dashboard";
import { rememberPeople } from "@/lib/cloudPeople";
import { ownerStorageKey } from "./TeamOverview";
import { thisComputer } from "@/lib/platform";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { AccountStatus, CloudWorkspaceListItem } from "@/lib/api";

// PRO-23 CS-19, end to end through the real stores: a waiting cloud tab shows
// in the dashboard's Needs-you column and the dock badge, raises one notice,
// and the notice, the card and the palette open it without waking anything.

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  status: null as unknown as AccountStatus,
  badge: vi.fn(async () => undefined),
  sendNotification: vi.fn(),
  resume: vi.fn(),
  workspaceConnection: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke, convertFileSrc: (path: string) => path }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => undefined) }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ setBadgeCount: mocks.badge }) }));
vi.mock("@tauri-apps/plugin-notification", () => ({
  isPermissionGranted: vi.fn(async () => true),
  requestPermission: vi.fn(async () => "granted"),
  sendNotification: mocks.sendNotification,
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn(), revealItemInDir: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ ask: vi.fn(), open: vi.fn() }));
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
// The new-workspace form has its own tests; here only that the palette opens it.
const openNewWorkspace = vi.hoisted(() => vi.fn());
vi.mock("@/components/cloud/NewCloudWorkspaceDialog", () => ({ openNewCloudWorkspace: openNewWorkspace }));
vi.mock("@/lib/cloudConnections", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/cloudConnections")>();
  return { ...original, wakeCloudConnection: vi.fn(original.wakeCloudConnection), retainCloudConnection: vi.fn(original.retainCloudConnection) };
});

const { AgentDashboard } = await import("./AgentDashboard");
const { CommandPalette } = await import("@/components/command/CommandPalette");
const { Toasts } = await import("@/components/ui/Toasts");
const notify = await import("@/lib/notify");
const catalog = await import("@/lib/cloudCatalog");
const sessions = await import("@/lib/sessions");
const terminal = await import("@/lib/terminal");
const connections = await import("@/lib/cloudConnections");
const { resetCloudAgents } = await import("@/lib/cloudAgents");
const { resetCloudSessions } = await import("@/lib/cloudSessions");
const prefs = await import("@/lib/prefs");
const { CloudOrganizations } = await import("@/components/layout/CloudOrganizations");

const ORG = "org-a";
const OTHER = "org-b";
const acmeApi = { identity: "github.com/acme/api", fullName: "acme/api", cloneUrl: "https://github.com/acme/api.git", primary: true };
const betaSite = { identity: "github.com/beta/site", fullName: "beta/site", cloneUrl: "https://github.com/beta/site.git", primary: true };

function item(id: string, orgId: string, fields: Record<string, unknown> = {}): CloudWorkspaceListItem {
  return {
    workspace: { id, orgId, name: id, provider: "box", state: "ready", accessMode: "organization", createdAt: 1, updatedAt: 10, releaseDisposition: null, repositories: [acmeApi], ...fields },
    latestOperation: null,
  } as CloudWorkspaceListItem;
}

const session = (id: string, title: string, status: string, fields: Record<string, unknown> = {}) => ({
  id,
  projectPath: "/workspace",
  cwd: "/workspace",
  title,
  created: "2026-09-30T10:00:00.000Z",
  modified: "2026-09-30T11:00:00.000Z",
  lastMessageAt: "2026-09-30T10:30:00.000Z",
  archived: false,
  pinned: false,
  tabs: [{ id: `${id}-tab`, harness: "claude", title: null, model: "opus", permissionMode: "default", status, created: "2026-09-30T10:00:00.000Z", modified: "2026-09-30T10:00:00.000Z" }],
  ...fields,
});

const pending = (count: number) => ({ online: true, reportedAt: Date.now(), activeTurns: 0, pendingApprovals: count });

/** A poll of the organization's list: the same rows each time unless changed. */
async function poll(orgId: string, workspaces: CloudWorkspaceListItem[]) {
  await act(async () => {
    await catalog.ingestCloudList({ workspaces, quota: { used: workspaces.length, limit: 3 } }, orgId);
    await Promise.resolve();
  });
}

async function settle() {
  await act(async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  });
}

function expectNoWake() {
  expect(mocks.resume).not.toHaveBeenCalled();
  expect(mocks.workspaceConnection).not.toHaveBeenCalled();
  expect(connections.wakeCloudConnection).not.toHaveBeenCalled();
  expect(connections.retainCloudConnection).not.toHaveBeenCalled();
}

const acmeWorkspaces = (count: number) => [item("ws-1", ORG, { runtimeActivity: pending(count) }), item("ws-2", ORG, { runtimeActivity: { online: true, reportedAt: 1, activeTurns: 1, pendingApprovals: 0 } }), item("ws-3", ORG, { state: "suspended" })];

// jsdom draws nothing, so it has no scrolling.
Element.prototype.scrollIntoView ??= function () {};
Element.prototype.scrollTo ??= function () {} as typeof Element.prototype.scrollTo;

beforeEach(async () => {
  prefs.setPrefs({ dashboard: DEFAULT_DASHBOARD_PREFERENCES, hiddenOrganizations: [], organizationDisplay: "all", selectedOrganization: null });
  mocks.status = {
    state: "signed-in",
    identity: { name: "A", email: "a@example.com", organization: "Acme", organizationId: ORG },
    expiresAt: null,
    lastError: null,
    context: { account: "a", scope: "s", revision: "s:1" },
    multiOrg: true,
    organizations: [
      { id: ORG, name: "Acme", role: "admin", isPersonal: false, cloud: { enabled: true, flags: {} } },
      { id: OTHER, name: "Beta", role: "member", isPersonal: false, cloud: { enabled: true, flags: {} } },
    ],
  } as AccountStatus;
  mocks.invoke.mockReset().mockImplementation(async (command: string) => {
    if (command === "cloud_agent_cache_load") return { tabs: {} };
    if (command === "cloud_agent_outbox" || command === "cloud_agent_checkpoints") return [];
    if (command === "session_summaries" || command === "list_sessions") return [];
    if (command === "list_projects") return { projects: [], lastSelected: null };
    return undefined;
  });
  for (const fn of [mocks.resume, mocks.workspaceConnection, mocks.sendNotification, mocks.badge, connections.wakeCloudConnection, connections.retainCloudConnection]) vi.mocked(fn).mockClear();
  act(() => sessions.selectSession(null));
  // The cache the catalog saved says what each workspace's runtime last listed.
  await poll(ORG, acmeWorkspaces(0));
  catalog.cacheCloudSessions(ORG, "ws-1", [session("s1", "Fix login redirect", "in_progress", { branch: "terminalx/fix-login-3f2a" })] as never, ["session/2"]);
  catalog.cacheCloudSessions(ORG, "ws-2", [session("s2", "Add tests", "in_progress")] as never, ["session/2"]);
  catalog.cacheCloudSessions(ORG, "ws-3", [session("s3", "Long task", "in_progress")] as never, ["session/2"]);
  await poll(OTHER, [item("ws-b", OTHER, { repositories: [betaSite] })]);
  catalog.cacheCloudSessions(OTHER, "ws-b", [session("sb", "Landing page copy", "completed", { branch: "feature/landing" })] as never, ["session/2"]);
  notify.startNotifications();
  await settle();
});

afterEach(() => {
  cleanup();
  catalog.resetCloudCatalog();
  resetCloudAgents();
  resetCloudSessions();
  localStorage.removeItem(ownerStorageKey("a", ORG));
  localStorage.removeItem(ownerStorageKey("a", OTHER));
});

describe("a waiting cloud tab", () => {
  it("notifies and badges a hidden organization's question, and reveals its section when the notice opens", async () => {
    prefs.setPrefs({ hiddenOrganizations: [OTHER] });
    window.dispatchEvent(new Event("focus"));
    render(<TooltipProvider><CloudOrganizations /><Toasts /></TooltipProvider>);
    const beta = () => screen.queryAllByTestId("cloud-org-list").find((section) => section.getAttribute("data-org") === OTHER) ?? null;
    expect(beta()).toBeNull();
    await poll(OTHER, [item("ws-b", OTHER, { repositories: [betaSite], runtimeActivity: pending(1) })]);
    await settle();
    expect(mocks.badge).toHaveBeenLastCalledWith(1);
    const body = await screen.findByText("Landing page copy · Beta cloud. Open the session to review its pending request.", { exact: true });
    const toast = body.closest<HTMLElement>('[role="status"]')!;
    expect(toast?.getAttribute("role")).toBe("status");
    expect(toast.textContent).toContain("Claude needs attention");
    fireEvent.click(toast);
    expect(sessions.getSessionStore().selectedSessionId).toBe(`cloud:${OTHER}:ws-b:sb`);
    expect(within(beta()!).getByRole("button", { name: "Beta" }).getAttribute("aria-expanded")).toBe("true");
    expect(prefs.getPrefs().hiddenOrganizations).toEqual([OTHER]);
    act(() => sessions.selectSession(null));
    expect(beta()).toBeNull();
    expectNoWake();
  });

  it("keeps a failure in a non-selected organization in Needs you, notifications, and the dock badge", async () => {
    prefs.setPrefs({ organizationDisplay: "one", selectedOrganization: ORG });
    window.dispatchEvent(new Event("blur"));
    await poll(OTHER, [item("failed-ws", OTHER, { repositories: [betaSite], state: "attention-required" })]);
    act(() => catalog.cacheCloudSessions(OTHER, "failed-ws", [session("failed-s", "Recover deployment", "idle")] as never, ["session/2"]));
    await settle();
    expect(mocks.sendNotification).toHaveBeenCalledWith(expect.objectContaining({ title: "TerminalX — Claude hit a problem" }));
    expect(mocks.badge).toHaveBeenLastCalledWith(1);
    render(<TooltipProvider><AgentDashboard /></TooltipProvider>);
    expect(within(screen.getByRole("region", { name: "Needs you" })).getByTestId("cloud-agent-card").textContent).toContain("Recover deployment");
    expect(within(screen.getByRole("region", { name: "Needs you" })).getByText("Workspace needs recovery")).toBeTruthy();
    expectNoWake();
  });

  it("shows in Needs you, counts in the dock badge, raises one notice across polls, and its notice opens the tab without waking", async () => {
    window.dispatchEvent(new Event("blur"));
    // The list now says ws-1 waits on an approval; polled three times.
    for (let i = 0; i < 3; i++) await poll(ORG, acmeWorkspaces(1));
    await settle();
    expect(mocks.sendNotification).toHaveBeenCalledTimes(1);
    expect(mocks.sendNotification.mock.calls[0][0]).toMatchObject({ title: "TerminalX — Claude needs attention" });
    expect(String(mocks.sendNotification.mock.calls[0][0].body)).toContain("Fix login redirect · Acme cloud");
    // Waiting, plus Beta's finished and unread session: two want the reader back.
    expect(mocks.badge).toHaveBeenLastCalledWith(2);

    // Focused, a new wait elsewhere raises an in-app notice; clicking it selects that session and tab.
    window.dispatchEvent(new Event("focus"));
    render(<Toasts />);
    await poll(ORG, [...acmeWorkspaces(1).slice(0, 1), item("ws-2", ORG, { runtimeActivity: pending(1) }), acmeWorkspaces(1)[2]]);
    await settle();
    const body = await screen.findByText("Add tests · Acme cloud. Open the session to review its pending request.", { exact: true });
    const toast = body.closest<HTMLElement>('[role="status"]')!;
    expect(toast?.getAttribute("role")).toBe("status");
    expect(toast.textContent).toContain("Claude needs attention");
    fireEvent.click(toast);
    expect(sessions.getSessionStore().selectedSessionId).toBe(`cloud:${ORG}:ws-2:s2`);
    expect(terminal.getTerminalState().selected[`cloud:${ORG}:ws-2:s2`]).toEqual({ kind: "agent", id: "s2-tab" });
    expect(mocks.sendNotification).toHaveBeenCalledTimes(1);
    expectNoWake();
  });
});

describe("the Agent Dashboard", () => {
  it("always includes hidden Needs you; Working and Done follow visibility, with search finding hidden sessions", async () => {
    prefs.setPrefs({ hiddenOrganizations: [ORG, OTHER] });
    await poll(ORG, acmeWorkspaces(1));
    render(<TooltipProvider><AgentDashboard /></TooltipProvider>);
    await settle();
    expect(within(screen.getByRole("region", { name: "Needs you" })).getAllByTestId("cloud-agent-card")).toHaveLength(1);
    expect(within(screen.getByRole("region", { name: "Working" })).queryAllByTestId("cloud-agent-card")).toHaveLength(0);
    expect(within(screen.getByRole("region", { name: "Done" })).queryAllByTestId("cloud-agent-card")).toHaveLength(0);
    fireEvent.change(screen.getByRole("textbox", { name: "Search sessions" }), { target: { value: "Landing page copy" } });
    await waitFor(() => expect(within(screen.getByRole("region", { name: "Done" })).getByTestId("cloud-agent-card").textContent).toContain("Landing page copy"));
    expectNoWake();
  });

  it("puts cloud sessions in Needs you, Working and Done like local ones, never a stopped one in Working, and opens a card without waking", async () => {
    await poll(ORG, acmeWorkspaces(1));
    render(
      <TooltipProvider>
        <AgentDashboard />
      </TooltipProvider>,
    );
    await settle();
    const column = (label: string) => screen.getByRole("region", { name: label });
    const cards = (label: string) => within(column(label)).queryAllByTestId("cloud-agent-card").map((card) => card.getAttribute("data-session"));
    expect(cards("Needs you")).toEqual([`cloud:${ORG}:ws-1:s1`]);
    expect(cards("Working")).toEqual([`cloud:${ORG}:ws-2:s2`]);
    // Beta's finished session and the stopped workspace's (cached "working") one are Done.
    expect(cards("Done").sort()).toEqual([`cloud:${ORG}:ws-3:s3`, `cloud:${OTHER}:ws-b:sb`].sort());
    expect(within(column("Needs you")).getByText("Waiting for your decision")).toBeTruthy();

    fireEvent.click(within(column("Needs you")).getByTestId("cloud-agent-card"));
    expect(sessions.getSessionStore().selectedSessionId).toBe(`cloud:${ORG}:ws-1:s1`);
    expect(terminal.getTerminalState().selected[`cloud:${ORG}:ws-1:s1`]).toEqual({ kind: "agent", id: "s1-tab" });
    expectNoWake();
  });
});

describe("the command palette", () => {
  const openPalette = () =>
    render(
      <TooltipProvider>
        <CommandPalette open onOpenChange={() => undefined} onOpenSettings={() => undefined} onCreated={() => undefined} />
      </TooltipProvider>,
    );

  it("omits hidden sessions from recents while search can still find and open them", async () => {
    prefs.setPrefs({ hiddenOrganizations: [OTHER] });
    openPalette();
    await screen.findByRole("option", { name: /Fix login redirect/ });
    expect(screen.queryByRole("option", { name: /Landing page copy/ })).toBeNull();
    fireEvent.change(screen.getByPlaceholderText(/Search sessions/), { target: { value: "Landing page copy" } });
    fireEvent.click(await screen.findByRole("option", { name: /Landing page copy/ }));
    await waitFor(() => expect(sessions.getSessionStore().selectedSessionId).toBe(`cloud:${OTHER}:ws-b:sb`));
    expect(prefs.getPrefs().hiddenOrganizations).toEqual([OTHER]);
    expectNoWake();
  });

  it.each([
    ["title", "login redirect", "Fix login redirect"],
    ["repository", "acme/api", "Fix login redirect"],
    ["branch", "fix-login-3f2a", "Fix login redirect"],
    ["another organization's branch", "feature/landing", "Landing page copy"],
  ])("finds a cloud session by %s", async (_what, query, title) => {
    openPalette();
    fireEvent.change(screen.getByPlaceholderText(/Search sessions/), { target: { value: query } });
    const option = await screen.findByRole("option", { name: new RegExp(title) });
    expect(option.textContent).toContain("cloud");
  });

  it("opens a result by selecting it, without a wake", async () => {
    const frame = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      callback(0);
      return 0;
    });
    try {
      openPalette();
      fireEvent.change(screen.getByPlaceholderText(/Search sessions/), { target: { value: "landing page" } });
      fireEvent.click(await screen.findByRole("option", { name: /Landing page copy/ }));
      await waitFor(() => expect(sessions.getSessionStore().selectedSessionId).toBe(`cloud:${OTHER}:ws-b:sb`));
      expectNoWake();
    } finally {
      frame.mockRestore();
    }
  });

  describe("the entries that replace the full-window cloud page (PRO-68)", () => {
    const frames = () =>
      vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
        callback(0);
        return 0;
      });
    const search = (value: string) => fireEvent.change(screen.getByPlaceholderText(/Search sessions/), { target: { value } });

    it("no longer has the old page's command", async () => {
      openPalette();
      search("cloud workspace session");
      await screen.findByRole("option", { name: /Go to cloud session…/ });
      expect(screen.queryByRole("option", { name: /Open a cloud workspace session/ })).toBeNull();
    });

    it("Go to cloud session… keeps the palette open on the cloud sessions; choosing one selects it without a wake", async () => {
      const frame = frames();
      try {
        const onOpenChange = vi.fn();
        render(
          <TooltipProvider>
            <CommandPalette open onOpenChange={onOpenChange} onOpenSettings={() => undefined} onCreated={() => undefined} />
          </TooltipProvider>,
        );
        search("go to cloud");
        fireEvent.click(await screen.findByRole("option", { name: /Go to cloud session…/ }));
        expect(onOpenChange).not.toHaveBeenCalledWith(false);
        const input = (await screen.findByPlaceholderText("Search cloud sessions…")) as HTMLInputElement;
        expect(input.value).toBe("");
        // Only cloud sessions are listed, both organizations', by kind: no command, project or local row.
        await screen.findByRole("option", { name: /Fix login redirect/ });
        const options = screen.getAllByRole("option");
        expect(options.every((option) => /cloud/.test(option.textContent ?? ""))).toBe(true);
        expect(screen.queryByRole("option", { name: /Go to cloud session…/ })).toBeNull();
        expect(screen.queryByRole("option", { name: /New cloud workspace…/ })).toBeNull();
        // What is typed next searches those sessions only.
        fireEvent.change(input, { target: { value: "landing" } });
        await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(1));
        fireEvent.click(await screen.findByRole("option", { name: /Landing page copy/ }));
        await waitFor(() => expect(sessions.getSessionStore().selectedSessionId).toBe(`cloud:${OTHER}:ws-b:sb`));
        expectNoWake();
      } finally {
        frame.mockRestore();
      }
    });

    it("New cloud workspace… opens the form for an admin of the default organization, and creates nothing by itself", async () => {
      const frame = frames();
      try {
        openPalette();
        search("new cloud workspace");
        fireEvent.click(await screen.findByRole("option", { name: /New cloud workspace…/ }));
        await waitFor(() => expect(openNewWorkspace).toHaveBeenCalledTimes(1));
        expectNoWake();
      } finally {
        frame.mockRestore();
      }
    });

    it("does not offer New cloud workspace… to a member, who could only be refused", async () => {
      mocks.status = { ...mocks.status, organizations: mocks.status.organizations!.map((org) => (org.id === ORG ? { ...org, role: "member" } : org)) } as AccountStatus;
      openPalette();
      search("cloud workspace");
      await screen.findByRole("option", { name: /Go to cloud session…/ });
      expect(screen.queryByRole("option", { name: /New cloud workspace…/ })).toBeNull();
    });

    it("offers neither entry while signed out", async () => {
      mocks.status = { state: "signed-out", identity: null, expiresAt: null, lastError: null } as unknown as AccountStatus;
      openPalette();
      search("cloud");
      await settle();
      expect(screen.queryByRole("option", { name: /Go to cloud session…/ })).toBeNull();
      expect(screen.queryByRole("option", { name: /New cloud workspace…/ })).toBeNull();
    });
  });
});


it("filters table sessions by cloud owner and archive state and opens an archived row without waking", async () => {
  mocks.status.phase2Readiness = { [ORG]: ["team.presence.v1"] };
  rememberPeople([{ userId: "amy", displayName: "Amy" }, { userId: "zoe", displayName: "Zoe" }]);
  await poll(ORG, [item("ws-1", ORG, { createdBy: "amy", state: "suspended" })]);
  await poll(OTHER, [item("ws-b", OTHER, { createdBy: "zoe", repositories: [betaSite] })]);
  act(() => catalog.cacheCloudSessions(ORG, "ws-1", [session("old", "Archived cloud work", "idle", { archived: true })] as never, ["session/2"]));
  render(<TooltipProvider><AgentDashboard /></TooltipProvider>);
  await settle();
  fireEvent.pointerDown(screen.getByRole("button", { name: "Display" }), { button: 0, ctrlKey: false });
  fireEvent.click(await screen.findByRole("button", { name: "Table" }));
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  expect(screen.queryByRole("row", { name: /Archived cloud work/ })).toBeNull();
  fireEvent.pointerDown(screen.getByRole("button", { name: "Hiding archived" }), { button: 0, ctrlKey: false });
  fireEvent.click(await screen.findByRole("menuitemradio", { name: "Only archived" }));
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  expect(screen.getByRole("button", { name: "People: Everyone · 1" })).toBeTruthy();
  // The people picker (02.05): Amy alone.
  fireEvent.pointerDown(screen.getByRole("button", { name: "By Anyone" }), { button: 0, ctrlKey: false });
  const picker = await screen.findByRole("menu");
  expect(within(picker).getByRole("menuitem", { name: "Anyone" })).toBeTruthy();
  fireEvent.change(within(picker).getByRole("textbox", { name: "Filter people" }), { target: { value: "am" } });
  expect(within(picker).queryByRole("menuitemcheckbox", { name: /Zoe/ })).toBeNull();
  fireEvent.click(within(picker).getByRole("menuitemcheckbox", { name: /Amy/ }));
  expect(within(picker).getByText(`Owner filter is saved on ${thisComputer}. Local sessions count as yours.`)).toBeTruthy();
  fireEvent.keyDown(picker, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  expect(screen.getByRole("button", { name: "By Amy" })).toBeTruthy();
  const row = await screen.findByRole("row", { name: /Archived cloud work/ });
  // A cloud owner is the member's profile, named beside it (PRO-288).
  expect(within(row).getByRole("button", { name: "View profile: Amy" })).toBeTruthy();
  act(() => rememberPeople([{ userId: "amy", displayName: "Amy Updated" }]));
  expect(within(row).getByRole("button", { name: "View profile: Amy Updated" })).toBeTruthy();
  expect(screen.queryByRole("row", { name: /Landing page copy/ })).toBeNull();
  fireEvent.click(row);
  expect(sessions.getSessionStore().selectedSessionId).toBe(`cloud:${ORG}:ws-1:old`);
  expectNoWake();
});

it("preserves the base dashboard toolbar and named owners while presence is held", async () => {
  rememberPeople([{ userId: "amy", displayName: "Amy" }]);
  await poll(ORG, [item("ws-1", ORG, { createdBy: "amy", runtimeActivity: { ...pending(0), activeTurns: 1 } })]);
  act(() => catalog.cacheCloudSessions(ORG, "ws-1", [
    session("s1", "Fix login redirect", "idle", { lastMessageAt: new Date().toISOString() }),
  ] as never, ["session/2"]));
  prefs.setPrefs({ dashboard: { ...DEFAULT_DASHBOARD_PREFERENCES, view: "table", owners: ["amy"] } });
  render(<TooltipProvider><AgentDashboard /></TooltipProvider>);
  expect(screen.getByRole("button", { name: "People: Amy" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "By Anyone" })).toBeNull();
  expect(screen.getByRole("group", { name: "Active now: Amy" })).toBeTruthy();
  const row = await screen.findByRole("row", { name: /Fix login redirect/ });
  expect(within(row).getByRole("button", { name: "View profile: Amy" })).toBeTruthy();
  expect(within(row).getByText("Amy", { exact: true })).toBeTruthy();
  expect(screen.queryByRole("row", { name: /Landing page copy/ })).toBeNull();
  expect(screen.queryByRole("columnheader", { name: "Where" })).toBeNull();
});

it("preserves each organisation’s people presentation and saved owner filters with mixed readiness", async () => {
  mocks.status.phase2Readiness = { [ORG]: ["team.presence.v1"] };
  rememberPeople([{ userId: "amy", displayName: "Amy" }, { userId: "zoe", displayName: "Zoe" }, { userId: "pat", displayName: "Pat" }]);
  await poll(ORG, [item("ws-1", ORG, { createdBy: "amy" })]);
  await poll(OTHER, [
    item("ws-b", OTHER, { createdBy: "zoe", runtimeActivity: { ...pending(0), activeTurns: 1 } }),
    item("ws-excluded", OTHER, { createdBy: "pat" }),
  ]);
  act(() => {
    catalog.cacheCloudSessions(OTHER, "ws-b", [
      session("sb", "Landing page copy", "in_progress", { modified: new Date().toISOString(), lastMessageAt: new Date().toISOString() }),
    ] as never, ["session/2"]);
    catalog.cacheCloudSessions(OTHER, "ws-excluded", [session("sx", "Exclude by saved owner", "idle")] as never, ["session/2"]);
  });
  localStorage.setItem(ownerStorageKey("a", ORG), JSON.stringify(["amy"]));
  prefs.setPrefs({ dashboard: { ...DEFAULT_DASHBOARD_PREFERENCES, view: "table", owners: ["zoe"] } });
  render(<TooltipProvider><AgentDashboard /></TooltipProvider>);

  expect(screen.getByRole("button", { name: "People: Zoe" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "By Amy" })).toBeTruthy();
  expect(screen.getByRole("group", { name: "Active now: Zoe" })).toBeTruthy();
  const ready = await screen.findByRole("row", { name: /Fix login redirect/ });
  const held = await screen.findByRole("row", { name: /Landing page copy/ });
  expect(within(ready).getByRole("button", { name: "View profile: Amy" })).toBeTruthy();
  expect(within(ready).queryByText("Amy", { exact: true })).toBeNull();
  expect(within(held).getByRole("button", { name: "View profile: Zoe" })).toBeTruthy();
  expect(within(held).getByText("Zoe", { exact: true })).toBeTruthy();
  expect(screen.queryByRole("row", { name: /Exclude by saved owner/ })).toBeNull();

  act(() => prefs.setPrefs({ selectedOrganization: OTHER, dashboard: { ...DEFAULT_DASHBOARD_PREFERENCES, view: "table", owners: ["zoe"] } }));
  expect(screen.queryByRole("button", { name: /^By / })).toBeNull();
  expect(screen.getByRole("button", { name: "People: Zoe" })).toBeTruthy();
  expect(screen.getByRole("row", { name: /Fix login redirect/ })).toBeTruthy();
  expect(screen.getByRole("row", { name: /Landing page copy/ })).toBeTruthy();
  expect(screen.queryByRole("row", { name: /Exclude by saved owner/ })).toBeNull();
});

it.each(["cache", "error"])("preserves cached owners and a saved By filter when the catalog has %s", async (availability) => {
  mocks.status.phase2Readiness = { [ORG]: ["team.presence.v1"] };
  rememberPeople([{ userId: "amy", displayName: "Amy" }]);
  await poll(ORG, [item("ws-1", ORG, { createdBy: "amy" })]);
  const org = catalog.getCloudCatalog().orgs[ORG]!;
  if (availability === "cache") org.source = "cache";
  else org.error = "cloud_workspace_unavailable";
  localStorage.setItem(ownerStorageKey("a", ORG), JSON.stringify(["amy"]));
  prefs.setPrefs({ dashboard: { ...DEFAULT_DASHBOARD_PREFERENCES, view: "table" } });
  render(<TooltipProvider><AgentDashboard /></TooltipProvider>);
  expect(screen.getByRole("button", { name: "By Amy" })).toBeTruthy();
  const row = await screen.findByRole("row", { name: /Fix login redirect/ });
  expect(within(row).getByRole("button", { name: "View profile: Amy" })).toBeTruthy();
  expect(screen.queryByRole("row", { name: /Add tests/ })).toBeNull();
  expect(screen.getByRole("row", { name: /Landing page copy/ })).toBeTruthy();
});

it("shows a cloud row's Active time from its workspace's lastActivityAt only, and a local row's from its own messages", async () => {
  const reported = Date.parse("2026-09-29T08:15:00.000Z");
  // ws-1 reports its last activity; ws-2 reports none. Both sessions saw a message at 10:30.
  await poll(ORG, [item("ws-1", ORG, { lastActivityAt: reported }), item("ws-2", ORG)]);
  const invoke = mocks.invoke.getMockImplementation()!;
  mocks.invoke.mockImplementation(async (command: string, ...rest: unknown[]) => command === "list_sessions"
    ? [session("local-1", "Local work", "idle", { projectPath: "/repo", cwd: "/repo" })]
    : invoke(command, ...rest));
  try {
    await act(async () => { await sessions.refreshSessions(); });
    render(<TooltipProvider><AgentDashboard /></TooltipProvider>);
    await settle();
    fireEvent.pointerDown(screen.getByRole("button", { name: "Display" }), { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole("button", { name: "Table" }));
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    const active = screen.getAllByRole("columnheader").findIndex((header) => header.textContent === "Active");
    const cell = async (name: RegExp) => within(await screen.findByRole("row", { name })).getAllByRole("cell")[active];
    // The workspace's time, not the session's last message or change.
    expect((await cell(/Fix login redirect/)).querySelector("time")?.dateTime).toBe("2026-09-29T08:15:00.000Z");
    // None reported: unknown, with no time borrowed from the session or the workspace's update.
    const unknown = await cell(/Add tests/);
    expect(unknown.querySelector("time")).toBeNull();
    expect(unknown.textContent).toBe("—");
    // A local row keeps its own last message.
    expect((await cell(/Local work/)).querySelector("time")?.dateTime).toBe("2026-09-30T10:30:00.000Z");
  } finally {
    mocks.invoke.mockImplementation(invoke);
    await act(async () => { await sessions.refreshSessions(); });
  }
});
