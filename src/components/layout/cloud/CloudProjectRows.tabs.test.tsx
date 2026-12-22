import { cleanup, fireEvent, render as baseRender, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CloudWorkspaceListItem } from "@/lib/api";
import type { CloudDashboardSession, CloudDashboardTab } from "@/lib/cloudDashboard";
import { buildCloudSessions, type CloudSessionRow } from "@/lib/cloudSessions";
import { getSessionStore, openWelcome } from "@/lib/sessions";
import type { TabStatus } from "@/types/session";
import { cloudSessionKey, type CloudProject } from "@/types/target";
import { threeAgentSession, threeAgentTab, threeAgentWorkspace } from "./cloudSessionFixtures.test-utils";
import { CloudProjectGroup, WorkspaceRows } from "./CloudProjectRows";
import { TooltipProvider } from "@/components/ui/tooltip";

const render = (ui: Parameters<typeof baseRender>[0], options?: Parameters<typeof baseRender>[1]) => baseRender(ui, { wrapper: TooltipProvider, ...options });

// Multi-provider cloud sessions keep a single compact sidebar row with overlapping
// ProviderIconStack badges (matching Local PC ConversationRow) and zero nested child rows.

const prepared = vi.hoisted(() => ({ rows: [] as CloudSessionRow[], dashboard: [] as CloudDashboardSession[] }));
vi.mock("@/lib/featureFlags", () => ({ featureFlags: { teamRoster: "team.roster.v1" }, useFeatureFlag: () => false }));
vi.mock("@/lib/organizationRoster", async (original) => ({
  ...await original<typeof import("@/lib/organizationRoster")>(),
  readOrganizationRoster: vi.fn(async () => undefined),
  useOrganizationRoster: () => ({ roster: null, error: null }),
}));
vi.mock("@/lib/account", () => ({ useAccount: () => ({ status: { state: "signed-out" } }), getAccount: () => ({ status: { state: "signed-out" } }), subscribeAccount: () => () => undefined }));
vi.mock("@/lib/cloudSessions", async (original) => ({ ...await original<typeof import("@/lib/cloudSessions")>(), useCloudAgentRan: () => false, useCloudWorkspaceSessions: (node: { item: CloudWorkspaceListItem }) => ({ sessions: node.item.workspace.id === "one" ? prepared.rows : [], capabilities: null, manage: false, known: true }) }));
vi.mock("@/lib/cloudDashboard", async (original) => ({ ...await original<typeof import("@/lib/cloudDashboard")>(), useCloudDashboard: () => prepared.dashboard }));
vi.mock("@/lib/sidebarFilter", () => ({ useSidebarFilter: () => ({ active: false }) }));
vi.mock("@/components/issues/IssuePipelineSettingsDialog", () => ({ CloudIssuePipelineSettingsDialog: () => null }));

const key = cloudSessionKey("workspace-org", "one", "agents");

function node(item: CloudWorkspaceListItem) {
  return { key: "cloud:workspace-org:one" as const, item, placedBy: "server" as const };
}

/** A project holding workspace `one` (its sessions drawn flat under the project) and an unopened workspace `two`. */
function project(item: CloudWorkspaceListItem): CloudProject {
  const two = { workspace: { ...item.workspace, id: "two", name: "Two" }, latestOperation: null } as CloudWorkspaceListItem;
  return { key: "cloud:workspace-org:github.com/acme/api", orgId: "workspace-org", identity: "github.com/acme/api", fullName: "acme/api", selected: true, pinned: false, blank: false, workspaces: [node(item), { key: "cloud:workspace-org:two", item: two, placedBy: "server" }] };
}

function renderNamed(item: CloudWorkspaceListItem) {
  return render(<ul><WorkspaceRows node={node(item)} named open onLifecycle={() => undefined} /></ul>);
}

function sessionRow() {
  return screen.getByTestId("cloud-session-row");
}

/** What the session row says of its status to assistive technology. */
function sessionStatusText() {
  return sessionRow().querySelector("span[hidden]")?.textContent ?? "";
}

function dashboardSession(tabs: [string, TabStatus][]): CloudDashboardSession {
  return {
    key, id: key, kind: "cloud", orgId: "workspace-org", orgName: "Org", workspaceId: "one", workspaceName: "One", sessionId: "agents",
    tabs: tabs.map(([tabId, status]) => ({ tabId, status, title: null, requestIds: [], waitingOn: null, from: "live" }) as unknown as CloudDashboardTab),
  } as unknown as CloudDashboardSession;
}

afterEach(() => {
  prepared.rows = [];
  prepared.dashboard = [];
  openWelcome();
  cleanup();
});

describe("a cloud session's single-row overlapping provider icons and urgent status", () => {
  it("renders overlapping provider icons inline on the single session row with no nested tab rows and reports the most urgent status", () => {
    const item = threeAgentWorkspace();
    prepared.rows = buildCloudSessions({ item, live: [threeAgentSession()] });
    renderNamed(item);
    expect(screen.queryByTestId("cloud-session-tabs")).toBeNull();
    expect(screen.queryByTestId("cloud-session-tab-row")).toBeNull();
    const stack = within(sessionRow()).getByTestId("provider-icon-stack");
    expect(stack.getAttribute("data-providers")).toBe("claude,codex");
    // Working outranks an unread reply and idle.
    expect(sessionStatusText()).toBe("Working");
  });

  it("selects the cloud session when clicking the row trigger or its overlapping provider icon stack", () => {
    const item = threeAgentWorkspace();
    prepared.rows = buildCloudSessions({ item, live: [threeAgentSession()] });
    renderNamed(item);
    fireEvent.click(within(sessionRow()).getByTestId("provider-icon-stack"));
    expect(getSessionStore().selectedSessionId).toBe(key);
  });

  it("shows the one provider of a single-agent session as one icon, with no nested tab rows", () => {
    const item = threeAgentWorkspace();
    const one = threeAgentSession();
    one.tabs = one.tabs.slice(0, 1);
    one.activeTab = one.tabs[0].id;
    prepared.rows = buildCloudSessions({ item, live: [one] });
    renderNamed(item);
    expect(sessionRow()).toBeTruthy();
    expect(within(sessionRow()).getByTestId("provider-icon-stack").getAttribute("data-providers")).toBe(one.tabs[0].harness);
    expect(screen.queryByTestId("cloud-session-tabs")).toBeNull();
    expect(screen.queryByTestId("cloud-session-tab-row")).toBeNull();
  });

  it("keeps cached multi-provider icons on a stopped workspace while reporting no working state", () => {
    const item = threeAgentWorkspace({ state: "suspended" });
    prepared.rows = buildCloudSessions({ item, cached: { sessions: [threeAgentSession()], capabilities: [], at: 1 } });
    renderNamed(item);
    expect(within(sessionRow()).getByTestId("provider-icon-stack").getAttribute("data-providers")).toBe("claude,codex");
    expect(sessionStatusText()).toBe("No changes");
  });

  it("reads Needs you on the session row when any tab has a pending permission", () => {
    const item = threeAgentWorkspace();
    prepared.rows = buildCloudSessions({ item, live: [threeAgentSession()], agentTabs: [threeAgentTab("tab-claude", "claude", "idle", 1)] });
    renderNamed(item);
    expect(sessionStatusText()).toBe("Needs you");
  });

  it("lists no provider stack or nested tabs for a workspace not shared with this person", () => {
    const item = threeAgentWorkspace({ you: { role: "none" }, launch: { sessionId: "agents" } });
    prepared.rows = buildCloudSessions({ item, live: [threeAgentSession()] });
    renderNamed(item);
    expect(screen.getAllByTestId("cloud-session-row")).toHaveLength(1);
    expect(screen.queryByTestId("provider-icon-stack")).toBeNull();
    expect(screen.queryByTestId("cloud-session-tab-row")).toBeNull();
  });

  it("renders single-row overlapping provider icons both flat under a project and under a named workspace row", () => {
    const item = threeAgentWorkspace();
    prepared.rows = buildCloudSessions({ item, live: [threeAgentSession()] });
    const flat = render(<CloudProjectGroup project={project(item)} onLifecycle={() => undefined} />);
    const row = sessionRow();
    expect(row.closest('[data-testid="cloud-workspace-group"]')).toBeNull();
    expect(row.closest('[data-testid="cloud-project-sessions"]')).toBeTruthy();
    expect(within(row).getByTestId("provider-icon-stack").getAttribute("data-providers")).toBe("claude,codex");
    expect(screen.queryByTestId("cloud-session-tab-row")).toBeNull();
    flat.unmount();

    renderNamed(item);
    const group = screen.getByTestId("cloud-workspace-group");
    expect(within(group).getByTestId("cloud-session-row").getAttribute("data-session")).toBe(key);
    expect(within(group).getByTestId("provider-icon-stack").getAttribute("data-providers")).toBe("claude,codex");
    expect(screen.queryByTestId("cloud-session-tab-row")).toBeNull();
  });

  it("takes the Dashboard's tab statuses when the Dashboard lists the session", () => {
    const item = threeAgentWorkspace();
    prepared.rows = buildCloudSessions({ item, live: [threeAgentSession()] });
    prepared.dashboard = [dashboardSession([["tab-codex", "idle"], ["tab-claude", "waiting"], ["tab-codex-2", "in_progress"]])];
    renderNamed(item);
    // Waiting (Needs you) outranks working and idle.
    expect(sessionStatusText()).toBe("Needs you");
  });
});
