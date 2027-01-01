import { act, cleanup, fireEvent, render as baseRender, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CloudWorkspaceListItem } from "@/lib/api";
import type { CloudProject } from "@/types/target";
import { takeAgentLoginsRequest, takeOrganizationRequest } from "@/lib/settingsLinks";
import { reconcileCloudAttention, resolveCloudAttention } from "@/lib/cloudAttention";
import { buildCloudSessions, type CloudSessionRow } from "@/lib/cloudSessions";
import type { CloudAgentTab } from "@/lib/cloudAgents";
import { getPrefs, setPrefs } from "@/lib/prefs";
import { resetPanelTabs, takePanelTab } from "@/lib/panelTab";
import { OPEN_CLOUD_DESKTOP_EVENT } from "@/lib/cloudBrowser";
import { getSessionStore, openWelcome } from "@/lib/sessions";
import { loadedSidebarSessions, sidebarOwner, unavailableSidebarOwner } from "./cloudSessionFixtures.test-utils";
import { ArchivedWorkspaces, CloudProjectGroup, RowToneMark } from "./CloudProjectRows";
import { CloudSessionTabRows } from "./CloudSessionTabRows";
import { DEFAULT_SIDEBAR_VISIBILITY, SidebarVisibilityContext } from "../ProjectRail";
import { handleSidebarListKeyDown } from "../SessionSidebar";
import { TooltipProvider } from "@/components/ui/tooltip";

const render = (ui: Parameters<typeof baseRender>[0], options?: Parameters<typeof baseRender>[1]) => baseRender(ui, { wrapper: TooltipProvider, ...options });

const owners = vi.hoisted(() => ({ enabled: false, members: [] as import("@/lib/organizationMembers").OrganizationMember[], error: null as unknown }));
vi.mock("@/lib/featureFlags", () => ({ featureFlags: { teamRoster: "team.roster.v1" }, useFeatureFlag: () => owners.enabled }));
vi.mock("@/lib/organizationRoster", async (original) => ({
  ...await original<typeof import("@/lib/organizationRoster")>(),
  readOrganizationRoster: vi.fn(async () => undefined),
  useOrganizationRoster: (_org: string, enabled: boolean) => ({ roster: enabled ? { members: owners.members } : null, error: owners.error }),
}));
const checkpointRows = vi.hoisted(() => ({ value: [] as CloudSessionRow[], manage: false }));
const cloudActions = vi.hoisted(() => ({
  stopCloudAgent: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({})),
  markCloudAgentRead: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => undefined),
  markCloudAgentUnread: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => undefined),
  forkAgentTab: vi.fn(async () => ({ sessionId: "s-forked", tabId: "t-forked", note: null, tab: null })),
  openWorkspaceSplitPane: vi.fn(),
  connected: false,
  canFork: false,
  canMarkUnread: false,
}));
const presence = vi.hoisted(() => ({ ready: false, workspaces: [] as import("@/lib/api").PresenceReadResponse["workspaces"] }));
vi.mock("@/lib/cloudPresence", () => ({
  useCloudPresence: () => ({ state: "live", activeMembers: [], workspaces: presence.workspaces }),
}));
vi.mock("@/lib/workspaceSplitTree", async (original) => ({
  ...await original<typeof import("@/lib/workspaceSplitTree")>(),
  openWorkspaceSplitPane: (...args: unknown[]) => cloudActions.openWorkspaceSplitPane(...args),
}));
vi.mock("@/lib/cloudAgents", async (original) => ({
  ...await original<typeof import("@/lib/cloudAgents")>(),
  stopCloudAgent: (...args: unknown[]) => cloudActions.stopCloudAgent(...args),
  markCloudAgentRead: (...args: unknown[]) => cloudActions.markCloudAgentRead(...args),
  markCloudAgentUnread: (...args: unknown[]) => cloudActions.markCloudAgentUnread(...args),
}));
vi.mock("@/lib/cloudConnections", async (original) => ({
  ...await original<typeof import("@/lib/cloudConnections")>(),
  useCloudConnection: () => ({
    state: cloudActions.connected ? "connected" : "idle",
    authority: cloudActions.connected ? "manage" : null,
  }),
  connectedCloudClient: () =>
    cloudActions.connected
      ? ({
          connection: { state: "connected", authority: "manage" },
          hasCapability: (cap: string) =>
            (cap === "checkpoints/1" && cloudActions.canFork) ||
            (cap === "session/6" && cloudActions.canMarkUnread),
          forkAgentTab: cloudActions.forkAgentTab,
          // After a turn the runtime writes its checkpoint, at which no copy can end.
          subscribeSession: async (_session: string, _tab: string, onEvent: (event: unknown) => void, options: { onReplayed: () => void }) => {
            onEvent({ seq: 11, payload: { type: "turn_completed", status: "ok" } });
            onEvent({ seq: 12, payload: { type: "turn_checkpoint" } });
            options.onReplayed();
            return () => {};
          },
        } as unknown as import("@terminalx/portable/workspace").WorkspaceRpcClient)
      : null,
}));

vi.mock("@/lib/account", () => ({ useAccount: () => ({ status: presence.ready ? { state: "signed-in", phase2Readiness: { "workspace-org": ["team.presence.v1"] } } : { state: "signed-out" } }), getAccount: () => ({ status: { state: "signed-out" } }), subscribeAccount: () => () => undefined }));
vi.mock("@/lib/cloudSessions", async (original) => ({ ...await original<typeof import("@/lib/cloudSessions")>(), useCloudAgentRan: () => false, useCloudWorkspaceSessions: (node: { item: CloudWorkspaceListItem }) => ({ sessions: node.item.workspace.id === "one" ? checkpointRows.value : [], capabilities: checkpointRows.manage ? ["session/2"] : null, manage: checkpointRows.manage, known: false }) }));
vi.mock("@/lib/cloudDashboard", async (original) => ({ ...await original<typeof import("@/lib/cloudDashboard")>(), useCloudDashboard: () => [] }));
vi.mock("@/lib/sidebarFilter", () => ({ useSidebarFilter: () => ({ active: false }) }));
vi.mock("@/components/issues/IssuePipelineSettingsDialog", () => ({ CloudIssuePipelineSettingsDialog: () => null }));

function project(grouped: boolean): CloudProject {
  const item = { workspace: { id: "one", orgId: "workspace-org", name: "One", state: "ready", provider: "box", authority: "participate", launch: { state: "failed", phase: "failed", category: "agent-sign-in-required", timings: { failedAt: 10 } } }, latestOperation: null } as unknown as CloudWorkspaceListItem;
  return { key: "cloud:workspace-org:github.com/acme/api", orgId: "workspace-org", identity: "github.com/acme/api", fullName: "acme/api", selected: true, pinned: false, blank: false, workspaces: [{ key: "cloud:workspace-org:one", item, placedBy: "server" }, ...(grouped ? [{ key: "cloud:workspace-org:two" as const, item: { workspace: { ...item.workspace, id: "two", name: "Two", launch: null }, latestOperation: null }, placedBy: "server" as const }] : [])] };
}
afterEach(() => { owners.enabled = false; owners.members = []; owners.error = null; checkpointRows.value = []; checkpointRows.manage = false; cloudActions.connected = false; cloudActions.canFork = false; cloudActions.canMarkUnread = false; cloudActions.stopCloudAgent.mockClear(); cloudActions.markCloudAgentRead.mockClear(); cloudActions.markCloudAgentUnread.mockClear(); cloudActions.forkAgentTab.mockClear(); cloudActions.openWorkspaceSplitPane.mockClear(); presence.ready = false; presence.workspaces = []; cleanup(); takeOrganizationRequest(); takeAgentLoginsRequest("workspace-org"); });
describe("attention under the workspace's sidebar row", () => {
  it.each([false, true])("shows a visible reason and separate accessible button (grouped=%s)", (grouped) => {
    render(<CloudProjectGroup project={project(grouped)} onLifecycle={() => undefined} />);
    const row = screen.getByTestId("cloud-row-attention");
    expect(row.textContent).toContain("The agent needs a working login.");
    expect(screen.getAllByText("Needs attention")[0]).toBeTruthy();
    const expanded = screen.getByRole("button", { name: "Collapse acme/api" });
    fireEvent.click(within(row).getByRole("button", { name: "Open Agent logins" }));
    expect(expanded.getAttribute("aria-expanded")).toBe("true");
    expect(takeOrganizationRequest()).toBe("workspace-org");
    expect(takeAgentLoginsRequest("workspace-org")).toBe(true);
    expect(row.closest("button")).toBeNull();
  });
});

const categories = ["agent-unavailable", "repository-clone-failed", "repository-access-denied", "repository-branch-not-found", "repository-clone-timed-out", "repository-path-occupied", "repository-empty", "workspace-disk-full", "repository-sync-failed", "branch-create-failed", "agent-start-failed", "agent-model-unavailable", "agent-sign-in-required", "runtime-interrupted", "runtime-storage-replaced", "payload-invalid", "launch-intent-unavailable", "runtime-unsupported", "launch-expired", "unknown-category", "credential-expired", "cloud_workspace_agent_credential_required"];
for (const grouped of [false, true]) describe(`launch failures on ${grouped ? "grouped" : "single"} workspace rows`, () => {
it.each(categories)("renders launch category %s on the actual sidebar row", (category) => {
  const value = project(grouped);
  value.workspaces[0].item.workspace.launch!.category = category;
  const attention = resolveCloudAttention(value.workspaces[0].item)!;
  render(<CloudProjectGroup project={value} onLifecycle={() => undefined} />);
  const row = screen.getByTestId("cloud-row-attention");
  expect(row.textContent).toContain(attention.recovery.action === "open-agent-logins" ? "The agent needs a working login." : attention.message.split(/(?<=\.)\s/)[0]);
  expect(within(row).getByRole("button", { name: attention.recovery.label })).toBeTruthy();
});
});

it("removes the row reason after recovery and shows a later failure again", () => {
  const value = project(false);
  const { rerender } = render(<CloudProjectGroup project={value} onLifecycle={() => undefined} />);
  expect(screen.getByTestId("cloud-row-attention")).toBeTruthy();
  const previous = value.workspaces[0].item;
  const recovered = reconcileCloudAttention({ ...previous, workspace: { ...previous.workspace,
    runtimeActivity: { online: true, reporting: true, stale: false, activeTurns: 1, pendingApprovals: 0, reportedAt: 20 },
  } }, previous);
  rerender(<CloudProjectGroup project={{ ...value, workspaces: [{ ...value.workspaces[0], item: recovered }] }} onLifecycle={() => undefined} />);
  expect(screen.queryByTestId("cloud-row-attention")).toBeNull();
  const newer = { ...previous, workspace: { ...previous.workspace, launch: { ...previous.workspace.launch!, timings: { ...previous.workspace.launch!.timings, failedAt: 30 } } } };
  rerender(<CloudProjectGroup project={{ ...value, workspaces: [{ ...value.workspaces[0], item: newer }] }} onLifecycle={() => undefined} />);
  expect(screen.getByTestId("cloud-row-attention")).toBeTruthy();
});

it("renders the operation failure beneath Needs attention", () => {
  const value = project(false);
  const row = value.workspaces[0].item;
  row.workspace.launch = null;
  row.workspace.state = "attention-required";
  row.latestOperation = { action: "resume", state: "failed", errorCode: "cloud_provider_unavailable" } as never;
  render(<CloudProjectGroup project={value} onLifecycle={() => undefined} />);
  expect(screen.getByTestId("cloud-row-attention").textContent).toContain("The provider did not answer.");
  expect(screen.getByRole("button", { name: "Retry wake" })).toBeTruthy();
});

it("says in the sidebar that a workspace's machine is gone, with no Retry resume (#1581)", () => {
  const value = project(false);
  const row = value.workspaces[0].item;
  row.workspace.launch = null;
  row.workspace.state = "attention-required";
  row.latestOperation = { action: "resume", state: "failed", errorCode: "cloud_provider_not_found" } as never;
  render(<CloudProjectGroup project={value} onLifecycle={() => undefined} />);
  const notice = screen.getByTestId("cloud-row-attention");
  expect(notice.textContent).toContain("This VM's machine no longer exists at the provider.");
  expect(notice.textContent).not.toContain("cloud_provider_not_found");
  expect(screen.queryByRole("button", { name: "Retry wake" })).toBeNull();
  expect(screen.getByRole("button", { name: "Delete VM" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Create new VM" })).toBeTruthy();
});

// Exercise the actual row builder: mocked prebuilt tabs would hide lost checkpoint dates.
it.each(["created", "lastMessageAt"] as const)("clears grouped-row attention from a checkpoint's later %s", (field) => {
  const value = project(true);
  const item = value.workspaces[0].item;
  const early = new Date(5).toISOString();
  const later = new Date(20).toISOString();
  const checkpoint = { tabId: "checkpoint-tab", live: false, unread: false, info: {
    sessionId: "checkpoint-session", harness: "claude", title: "Recovered task", status: "idle",
    pendingPermissions: [], created: early, lastMessageAt: early,
  } } as unknown as CloudAgentTab;
  checkpointRows.value = buildCloudSessions({ item, agentTabs: [checkpoint] });
  const { rerender } = render(<CloudProjectGroup project={value} onLifecycle={() => undefined} />);
  expect(screen.getByTestId("cloud-workspace-notice").getAttribute("data-workspace")).toBe("one");
  expect(screen.getByTestId("cloud-row-attention")).toBeTruthy();

  checkpointRows.value = buildCloudSessions({ item, agentTabs: [{ ...checkpoint, info: { ...checkpoint.info, [field]: later } }] });
  expect(checkpointRows.value[0].tabs[0][field]).toBe(later);
  // The catalog item is unchanged and has no recovery marker; only the checkpoint proves recovery.
  expect(resolveCloudAttention(item)).not.toBeNull();
  rerender(<CloudProjectGroup project={value} onLifecycle={() => undefined} />);
  expect(screen.queryByTestId("cloud-row-attention")).toBeNull();
  expect(screen.queryByTestId("cloud-workspace-notice")).toBeNull();
});


describe("flat cloud session rows and authorized owner identity", () => {
  function loaded() {
    const value = project(true);
    value.workspaces[0].item.workspace.launch = null;
    value.workspaces[0].item.workspace.createdBy = sidebarOwner.userId;
    checkpointRows.value = loadedSidebarSessions();
    return value;
  }
  it("renders multiple sessions directly under the project, retaining the unloaded workspace action", () => {
    owners.enabled = true;
    owners.members = [sidebarOwner];
    render(<CloudProjectGroup project={loaded()} onLifecycle={() => undefined} />);
    const rows = screen.getAllByTestId("cloud-session-row");
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.closest("li")?.parentElement?.parentElement?.parentElement?.getAttribute("data-testid")).toBe("cloud-project-sessions");
      expect(within(row).getByRole("button", { name: "VM owner: Avery Owner" })).toBeTruthy();
    }
    expect(rows[0].querySelector('[data-row-meta="pr"]')?.textContent).toBe("PR #42");
    expect(rows[1].querySelector('[data-row-meta="time"]')).toBeTruthy();
    expect(screen.getAllByTestId("cloud-workspace-group").map((row) => row.getAttribute("data-workspace"))).toEqual(["two"]);
    expect(screen.getByRole("button", { name: "Open to load sessions" })).toBeTruthy();
  });
  it("puts gated presence profiles outside the navigation buttons on flat and named rows", () => {
    const active = { userId: "bob", displayName: "Bob", photoUrl: null };
    presence.ready = true;
    presence.workspaces = ["one", "two"].map((workspaceId) => ({ workspaceId, owner: active, activeMembers: [active] }));
    const value = loaded();
    const view = render(<CloudProjectGroup project={value} onLifecycle={() => undefined} />);
    const row = screen.getAllByTestId("cloud-session-row")[0];
    const group = screen.getByTestId("cloud-workspace-group");
    for (const surface of [row, group]) {
      const profile = within(surface).getByRole("button", { name: /^View profile: Bob/ });
      expect(profile.parentElement?.closest("button")).toBeNull();
    }
    presence.ready = false;
    view.rerender(<CloudProjectGroup project={value} onLifecycle={() => undefined} />);
    expect(screen.queryByRole("button", { name: /^View profile: Bob/ })).toBeNull();
  });
  it.each(["missing", "no-creator", "disabled", "refused", "no-access"])("omits the unavailable owner circle when %s without leaking identity", (condition) => {
    const value = loaded();
    owners.enabled = condition !== "disabled";
    owners.members = [condition === "missing" ? unavailableSidebarOwner : sidebarOwner];
    if (condition === "no-creator") value.workspaces[0].item.workspace.createdBy = null;
    if (condition === "refused") owners.error = { code: "forbidden" };
    if (condition === "no-access") value.workspaces[0].item.workspace.you = { role: "none" } as never;
    render(<CloudProjectGroup project={value} onLifecycle={() => undefined} />);
    expect(screen.queryByRole("img", { name: "VM owner unavailable" })).toBeNull();
    expect(screen.queryByRole("button", { name: /VM owner: Avery/ })).toBeNull();
    expect(screen.queryByText(sidebarOwner.email)).toBeNull();
  });

  it("offers a 1-click Desktop action on running workspace rows and opens the computer panel + cloud desktop", () => {
    resetPanelTabs();
    setPrefs({ panelOpen: false });
    openWelcome();
    const events: Event[] = [];
    const onDesktop = (event: Event) => events.push(event);
    window.addEventListener(OPEN_CLOUD_DESKTOP_EVENT, onDesktop);
    try {
      const value = project(false);
      value.workspaces[0].item.workspace.launch = null;
      const { rerender } = render(<CloudProjectGroup project={value} onLifecycle={() => undefined} />);

      const desktopBtn = screen.getByRole("button", { name: "Open desktop for One" });
      fireEvent.click(desktopBtn);

      expect(getSessionStore().selectedCloudWorkspace).toBe("cloud:workspace-org:one");
      expect(getPrefs().panelOpen).toBe(true);
      expect(takePanelTab()).toBe("computer");
      expect(events.length).toBeGreaterThanOrEqual(1);

      // Suspended workspace rows do not render the quick Desktop icon button.
      const suspended = project(false);
      suspended.workspaces[0].item.workspace.launch = null;
      suspended.workspaces[0].item.workspace.state = "suspended";
      rerender(<CloudProjectGroup project={suspended} onLifecycle={() => undefined} />);
      expect(screen.queryByRole("button", { name: "Open desktop for One" })).toBeNull();
    } finally {
      window.removeEventListener(OPEN_CLOUD_DESKTOP_EVENT, onDesktop);
      resetPanelTabs();
    }
  });
});

describe("cloud sidebar row parity, focus rings, pointer blur, unread emphasis & treeitem navigation", () => {
  it("opens the local rows' hover card on a cloud session row, with lines only for what the row knows", () => {
    vi.useFakeTimers();
    try {
      const value = project(false);
      value.workspaces[0].item.workspace.launch = null;
      const base = loadedSidebarSessions();
      checkpointRows.value = [{ ...base[0], branch: "fix-login", tabs: [{ tabId: "t1", harness: "claude", title: null, status: "completed", unread: true, pendingApprovals: 0, live: false }] }];
      render(<CloudProjectGroup project={value} onLifecycle={() => undefined} />);
      const trigger = screen.getAllByTestId("cloud-session-row")[0].querySelector<HTMLElement>("button[data-row-trigger]")!;
      fireEvent.pointerMove(trigger);
      act(() => void vi.advanceTimersByTime(600));
      const card = document.querySelector<HTMLElement>("[data-testid='session-hover']")!;
      expect(card).toBeTruthy();
      expect(within(card).getByText("Review fix")).toBeTruthy();
      const facts = [...card.querySelectorAll("[data-card-fact]")].map((fact) => fact.getAttribute("data-card-fact"));
      expect(facts).toEqual(["status", "runs", "branch", "agent"]);
      expect(within(card).getByText("Cloud VM One")).toBeTruthy();
      expect(within(card).getByText("fix-login")).toBeTruthy();
      expect(card.querySelector("[data-card-fact='project']")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("marks unread with the foreground title and the local row's dot (no weight change), trailing StatusPinwheel, gates leading StatusMarkIcon by useSidebarVisibility, and blurs on pointer click", () => {
    const value = project(false);
    value.workspaces[0].item.workspace.launch = null;
    const base = loadedSidebarSessions();
    checkpointRows.value = [
      { ...base[0], tabs: [{ ...base[0].tabs[0], status: "completed", unread: true }] },
      { ...base[1], tabs: [{ ...base[1].tabs[0], status: "waiting", unread: false, pendingApprovals: 1 }] },
    ];
    const { rerender } = render(
      <SidebarVisibilityContext.Provider value={{ ...DEFAULT_SIDEBAR_VISIBILITY, showStatusMarks: false }}>
        <CloudProjectGroup project={value} onLifecycle={() => undefined} />
      </SidebarVisibilityContext.Provider>,
    );
    const rows = screen.getAllByTestId("cloud-session-row");
    expect(within(rows[0]).queryByRole("img", { name: "Unread" })).toBeNull();
    // Unread never changes the title's weight (it would re-truncate); it is the foreground colour and the local row's dot.
    const unreadTitle = rows[0].querySelector("[data-row-title]")!;
    expect(unreadTitle.className).not.toMatch(/font-(semibold|bold|medium)/);
    expect(unreadTitle.className).toContain("text-foreground");
    expect(rows[0].querySelectorAll('[data-testid="row-unread-dot"]')).toHaveLength(1);
    expect(rows[1].querySelector('[data-testid="row-unread-dot"]')).toBeNull();
    expect(rows[1].querySelector('[data-testid="row-status-dot"] [data-status-pinwheel="needs-you"]')).toBeTruthy();
    expect(rows[0].querySelector('[data-testid="status-none"]')).toBeNull();

    // Pointer click (detail > 0) blurs the primary row trigger so RowActions don't stay pinned.
    const trigger = rows[0].querySelector("button[data-row-trigger]") as HTMLButtonElement;
    trigger.focus();
    expect(document.activeElement).toBe(trigger);
    fireEvent.click(trigger, { detail: 1 });
    expect(document.activeElement).not.toBe(trigger);

    // Enabling showStatusMarks shows the leading StatusMarkIcon and suppresses the calm trailing pinwheel.
    rerender(
      <SidebarVisibilityContext.Provider value={{ ...DEFAULT_SIDEBAR_VISIBILITY, showStatusMarks: true }}>
        <CloudProjectGroup project={value} onLifecycle={() => undefined} />
      </SidebarVisibilityContext.Provider>,
    );
    const updatedRows = screen.getAllByTestId("cloud-session-row");
    expect(updatedRows[1].querySelector('[data-testid="row-status-dot"]')).toBeNull();
    expect(updatedRows[1].querySelector("[data-session-status]")).toBeTruthy();
  });

  it("gives ArchivedWorkspaceRow data-row-trigger, data-row-selected, rounded-lg, hover:bg-surface-hover and pointer blur", () => {
    const archivedNode = {
      key: "cloud:workspace-org:arch-1" as const,
      placedBy: "server" as const,
      item: {
        workspace: { id: "arch-1", orgId: "workspace-org", name: "Old task", state: "archived", provider: "box", accessMode: "organization", archivedAt: 1000, purgeAt: Date.now() + 86_400_000, createdAt: 1, updatedAt: 10 },
        latestOperation: null,
      } as unknown as CloudWorkspaceListItem,
    };
    render(<ArchivedWorkspaces orgId="workspace-org" nodes={[archivedNode]} onLifecycle={() => undefined} />);
    const toggle = screen.getByRole("button", { name: "Archived VMs (1)" });
    expect(toggle.className).toContain("focus-visible:ring-inset");
    fireEvent.click(toggle, { detail: 1 });

    const node = screen.getByTestId("cloud-workspace-node");
    const rowDiv = node.firstElementChild as HTMLElement;
    expect(rowDiv.className).toContain("rounded-lg");
    expect(rowDiv.className).toContain("hover:bg-surface-hover");
    const trigger = node.querySelector("button[data-row-trigger]") as HTMLButtonElement;
    expect(trigger).toBeTruthy();
    trigger.focus();
    fireEvent.click(trigger, { detail: 1 });
    expect(document.activeElement).not.toBe(trigger);
    expect(rowDiv.getAttribute("data-row-selected")).toBe("true");
  });

  it("navigates ArrowDown/ArrowUp across session rows and nested [role=treeitem][tabindex=0] cloud tab rows", () => {
    render(
      <nav onKeyDown={handleSidebarListKeyDown}>
        <button type="button" data-row-trigger>Session A</button>
        <CloudSessionTabRows
          sessionTitle="Session A"
          sessionSelected
          onOpen={() => undefined}
          tabs={[
            { tabId: "t1", harness: "claude", label: "Tab 1", status: "idle", front: true },
            { tabId: "t2", harness: "codex", label: "Tab 2", status: "in_progress", front: false },
          ]}
        />
        <button type="button" data-row-trigger>Session B</button>
      </nav>,
    );
    const sessionA = screen.getByRole("button", { name: "Session A" });
    const tabRows = screen.getAllByTestId("cloud-session-tab-row");
    const sessionB = screen.getByRole("button", { name: "Session B" });

    sessionA.focus();
    fireEvent.keyDown(sessionA, { key: "ArrowDown" });
    expect(document.activeElement).toBe(tabRows[0]);
    fireEvent.keyDown(tabRows[0], { key: "ArrowDown" });
    expect(document.activeElement).toBe(tabRows[1]);
    fireEvent.keyDown(tabRows[1], { key: "ArrowDown" });
    expect(document.activeElement).toBe(sessionB);
    fireEvent.keyDown(sessionB, { key: "ArrowUp" });
    expect(document.activeElement).toBe(tabRows[1]);
  });
});

describe("row tone marks", () => {
  it("draws working and changing rows as the working pinwheel, and every other tone as a still dot", () => {
    for (const tone of ["working", "changing"] as const) {
      const { container, unmount } = render(<RowToneMark tone={tone} />);
      const glyph = container.querySelector('[data-status-pinwheel="working"]');
      expect(glyph?.getAttribute("aria-hidden"), tone).toBe("true");
      expect(container.querySelector("[class*='animate-pulse']"), tone).toBeNull();
      unmount();
    }
    for (const tone of ["ready", "idle", "done", "needs-you", "stopped", "attention", "archived"] as const) {
      const { container, unmount } = render(<RowToneMark tone={tone} />);
      expect(container.querySelector("[data-status-pinwheel]"), tone).toBeNull();
      expect(container.querySelector("[class*='animate-pulse']"), tone).toBeNull();
      unmount();
    }
  });
});

describe("B1 & B2: Fork and Stop in cloud session ⋮ menu", () => {
  it("offers Fork and Stop in the session ⋮ menu and invokes session.fork / stopCloudAgent", async () => {
    checkpointRows.manage = true;
    cloudActions.connected = true;
    cloudActions.canFork = true;
    const base = loadedSidebarSessions()[0]!;
    checkpointRows.value = [
      {
        ...base,
        orgId: "workspace-org",
        workspaceId: "one",
        sessionId: "s-1",
        key: "cloud:workspace-org:one:s-1",
        title: "Working cloud chat",
        activeTab: "t-1",
        tabs: [
          { tabId: "t-1", harness: "claude", title: null, status: "in_progress", unread: false, pendingApprovals: 0, live: true },
        ],
      },
    ];
    const value = project(false);
    value.workspaces[0].item.workspace.launch = null;
    render(<CloudProjectGroup project={value} onLifecycle={() => undefined} />);

    const menuTrigger = screen.getByRole("button", { name: "Session menu for Working cloud chat" });
    fireEvent.pointerDown(menuTrigger, { button: 0, ctrlKey: false });
    fireEvent.click(menuTrigger);

    const forkItem = await screen.findByRole("menuitem", { name: /^Fork$/i });
    const stopItem = await screen.findByRole("menuitem", { name: /^Stop$/i });
    expect(forkItem).toBeTruthy();
    expect(stopItem).toBeTruthy();

    fireEvent.click(stopItem);
    await act(async () => { await Promise.resolve(); });
    expect(cloudActions.stopCloudAgent).toHaveBeenCalledWith(
      { organizationId: "workspace-org", workspaceId: "one" },
      "t-1",
      expect.anything(),
    );

    fireEvent.pointerDown(menuTrigger, { button: 0, ctrlKey: false });
    fireEvent.click(menuTrigger);
    fireEvent.click(await screen.findByRole("menuitem", { name: /^Fork$/i }));
    await act(async () => { await Promise.resolve(); });
    expect(cloudActions.forkAgentTab).toHaveBeenCalledWith({
      sessionId: "s-1",
      tabId: "t-1",
      endSeq: 11,
      into: "session",
    });
  });

  it("D8: offers both splits in cloud session ⋮ menu without folder-only actions", async () => {
    checkpointRows.manage = true;
    const base = loadedSidebarSessions()[0]!;
    checkpointRows.value = [
      {
        ...base,
        orgId: "workspace-org",
        workspaceId: "one",
        sessionId: "s-1",
        key: "cloud:workspace-org:one:s-1",
        title: "Cloud split chat",
        activeTab: "t-1",
        tabs: [
          { tabId: "t-1", harness: "claude", title: null, status: "idle", unread: false, pendingApprovals: 0, live: true },
        ],
      },
    ];
    const value = project(false);
    value.workspaces[0].item.workspace.launch = null;
    value.workspaces[0].item.workspace.authority = "manage";
    render(<CloudProjectGroup project={value} onLifecycle={() => undefined} />);

    const menuTrigger = screen.getByRole("button", { name: "Session menu for Cloud split chat" });
    fireEvent.pointerDown(menuTrigger, { button: 0, ctrlKey: false });
    fireEvent.click(menuTrigger);

    expect(screen.queryByRole("menuitem", { name: /folder|Finder/i })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: /Copy path/i })).toBeNull();

    const splitRight = await screen.findByRole("menuitem", { name: /^Open in a split on the right$/ });
    const splitDown = await screen.findByRole("menuitem", { name: /^Open in a split below$/ });
    expect(splitRight).toBeTruthy();
    expect(splitDown).toBeTruthy();

    fireEvent.click(splitRight);
    expect(cloudActions.openWorkspaceSplitPane).toHaveBeenCalledWith(
      "remote:cloud:workspace-org:one:s-1",
      expect.objectContaining({ direction: "horizontal", newKind: "chat", initialTitle: "Cloud split chat" }),
    );

    fireEvent.pointerDown(menuTrigger, { button: 0, ctrlKey: false });
    fireEvent.click(menuTrigger);
    fireEvent.click(await screen.findByRole("menuitem", { name: /^Open in a split below$/ }));
    expect(cloudActions.openWorkspaceSplitPane).toHaveBeenLastCalledWith(
      "remote:cloud:workspace-org:one:s-1",
      expect.objectContaining({ direction: "vertical", newKind: "chat", initialTitle: "Cloud split chat" }),
    );
  });

  it("marks all unread tabs of a multi-tab cloud session read when clicking Mark as read", async () => {
    checkpointRows.manage = true;
    cloudActions.connected = true;
    cloudActions.canMarkUnread = true;
    const base = loadedSidebarSessions()[0]!;
    checkpointRows.value = [
      {
        ...base,
        orgId: "workspace-org",
        workspaceId: "one",
        sessionId: "s-1",
        key: "cloud:workspace-org:one:s-1",
        title: "Multi-tab cloud chat",
        activeTab: "t-1",
        tabs: [
          { tabId: "t-1", harness: "claude", title: null, status: "idle", unread: false, pendingApprovals: 0, live: true },
          { tabId: "t-2", harness: "codex", title: null, status: "completed", unread: true, pendingApprovals: 0, live: true },
          { tabId: "t-3", harness: "claude", title: null, status: "completed", unread: true, pendingApprovals: 0, live: true },
        ],
      },
    ];
    const value = project(false);
    value.workspaces[0].item.workspace.launch = null;
    render(<CloudProjectGroup project={value} onLifecycle={() => undefined} />);

    const menuTrigger = screen.getByRole("button", { name: "Session menu for Multi-tab cloud chat" });
    fireEvent.pointerDown(menuTrigger, { button: 0, ctrlKey: false });
    fireEvent.click(menuTrigger);

    const markReadItem = await screen.findByRole("menuitem", { name: /^Mark as read$/ });
    fireEvent.click(markReadItem);
    await act(async () => { await Promise.resolve(); });

    expect(cloudActions.markCloudAgentRead).toHaveBeenCalledTimes(2);
    expect(cloudActions.markCloudAgentRead).toHaveBeenCalledWith(
      { organizationId: "workspace-org", workspaceId: "one" },
      "t-2",
      expect.anything(),
    );
    expect(cloudActions.markCloudAgentRead).toHaveBeenCalledWith(
      { organizationId: "workspace-org", workspaceId: "one" },
      "t-3",
      expect.anything(),
    );
  });

  it("marks both manually unread idle tabs and completed tabs with unread=false in one pass", async () => {
    checkpointRows.manage = true;
    cloudActions.connected = true;
    cloudActions.canMarkUnread = true;
    const base = loadedSidebarSessions()[0]!;
    checkpointRows.value = [
      {
        ...base,
        orgId: "workspace-org",
        workspaceId: "one",
        sessionId: "s-1",
        key: "cloud:workspace-org:one:s-1",
        title: "Mixed unread cloud chat",
        activeTab: "t-1",
        tabs: [
          { tabId: "t-1", harness: "claude", title: null, status: "idle", unread: true, pendingApprovals: 0, live: true },
          { tabId: "t-2", harness: "codex", title: null, status: "completed", unread: false, pendingApprovals: 0, live: true },
        ],
      },
    ];
    const value = project(false);
    value.workspaces[0].item.workspace.launch = null;
    render(<CloudProjectGroup project={value} onLifecycle={() => undefined} />);

    const menuTrigger = screen.getByRole("button", { name: "Session menu for Mixed unread cloud chat" });
    fireEvent.pointerDown(menuTrigger, { button: 0, ctrlKey: false });
    fireEvent.click(menuTrigger);

    fireEvent.click(await screen.findByRole("menuitem", { name: /^Mark as read$/ }));
    await act(async () => { await Promise.resolve(); });

    expect(cloudActions.markCloudAgentRead).toHaveBeenCalledTimes(2);
    expect(cloudActions.markCloudAgentRead).toHaveBeenCalledWith(
      { organizationId: "workspace-org", workspaceId: "one" },
      "t-1",
      expect.anything(),
    );
    expect(cloudActions.markCloudAgentRead).toHaveBeenCalledWith(
      { organizationId: "workspace-org", workspaceId: "one" },
      "t-2",
      expect.anything(),
    );
  });
});
