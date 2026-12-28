import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expectNoAutocorrect } from "@/test/autocorrect";
import type { AccountStatus, CloudWorkspaceListItem } from "@/lib/api";
import type { CloudCatalogState } from "@/lib/cloudCatalog";
import type { CloudDashboardSession } from "@/lib/cloudDashboard";
import type { SettingsTab } from "@/components/settings/SettingsPage";
import { TooltipProvider } from "@/components/ui/tooltip";
import { CloudVmsView } from "./CloudVmsView";

const mocks = vi.hoisted(() => {
  const leaseRelease = vi.fn();
  const fakeClient = {
    connection: { state: "connected" },
    hasCapability: () => true,
    onNotification: () => () => undefined,
    call: vi.fn(async () => ({})),
  };
  const fakeConnection = { client: fakeClient };
  const fakeState = { state: "connected" as const };
  const fakeLease = {
    key: "cloud:org-1:ws-1",
    connection: fakeConnection,
    client: fakeClient,
    current: () => fakeConnection,
    state: () => fakeState,
    ended: () => false,
    release: leaseRelease,
  };
  return {
    accountStatus: { state: "signed-out" } as AccountStatus,
    catalog: {
      owner: null,
      revision: null,
      loaded: true,
      orgs: {},
      createMemory: {},
      notices: [],
    } as CloudCatalogState,
    dashboardSessions: [] as CloudDashboardSession[],
    refreshCloudCatalog: vi.fn(async () => undefined),
    refreshCloudFeed: vi.fn(async () => undefined),
    usesCatalogFeed: vi.fn(() => false),
    resumeCloudWorkspace: vi.fn(async () => undefined),
    openNewCloudWorkspace: vi.fn(),
    openCloudSetup: vi.fn(),
    selectCloudSession: vi.fn(),
    selectSessionTab: vi.fn(),
    selectCloudWorkspace: vi.fn(),
    startCloudSessionIn: vi.fn(),
    showPanelTab: vi.fn(),
    openCloudDesktop: vi.fn(),
    setPrefs: vi.fn(),
    retainCloudConnection: vi.fn(async () => fakeLease),
    reconnectCloudWorkspace: vi.fn(),
    leaseRelease,
    fakeLease,
    desktopPaneProps: [] as Record<string, unknown>[],
    shareDialogProps: [] as Record<string, unknown>[],
    lifecycleDialogProps: [] as Record<string, unknown>[],
  };
});

vi.mock("@/lib/account", () => ({
  useAccount: () => ({ status: mocks.accountStatus, ready: true, busy: false }),
  getAccount: () => ({ status: mocks.accountStatus, ready: true, busy: false }),
  subscribeAccount: () => () => undefined,
}));

vi.mock("@/lib/cloudCatalog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/cloudCatalog")>();
  return {
    ...actual,
    useCloudCatalog: () => mocks.catalog,
    getCloudCatalog: () => mocks.catalog,
    refreshCloudCatalog: mocks.refreshCloudCatalog,
    refreshCloudFeed: mocks.refreshCloudFeed,
    usesCatalogFeed: mocks.usesCatalogFeed,
    resumeCloudWorkspace: mocks.resumeCloudWorkspace,
  };
});

vi.mock("@/lib/cloudDashboard", () => ({
  useCloudDashboard: () => mocks.dashboardSessions,
}));

vi.mock("@/lib/cloudConnections", () => ({
  useCloudConnection: () => ({
    state: "idle",
    capabilities: null,
    authority: null,
    refs: 0,
    waking: false,
    woke: false,
    reattaching: false,
    connects: 0,
  }),
  retainCloudConnection: mocks.retainCloudConnection,
  reconnectCloudWorkspace: mocks.reconnectCloudWorkspace,
  subscribeCloudConnections: () => () => undefined,
}));

vi.mock("@/lib/cloudSetupFlow", () => ({
  openCloudSetup: mocks.openCloudSetup,
}));

vi.mock("@/components/cloud/NewCloudWorkspaceDialog", () => ({
  openNewCloudWorkspace: mocks.openNewCloudWorkspace,
}));

vi.mock("@/lib/sessions", () => ({
  selectCloudSession: mocks.selectCloudSession,
  selectCloudWorkspace: mocks.selectCloudWorkspace,
  startCloudSessionIn: mocks.startCloudSessionIn,
}));

vi.mock("@/lib/terminal", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/terminal")>()), selectSessionTab: mocks.selectSessionTab }));

vi.mock("@/lib/panelTab", () => ({
  showPanelTab: mocks.showPanelTab,
}));

vi.mock("@/lib/cloudBrowser", () => ({
  openCloudDesktop: mocks.openCloudDesktop,
  useCloudDesktopAgent: () => null,
}));

vi.mock("@/lib/prefs", () => ({
  setPrefs: mocks.setPrefs,
}));

vi.mock("@/components/cloud/CloudDesktopPane", () => ({
  CloudDesktopPane: (props: Record<string, unknown>) => {
    mocks.desktopPaneProps.push(props);
    return (
      <div
        data-testid="mock-cloud-desktop-pane"
        data-asleep={String(props.asleep)}
        data-control={String(props.control)}
        data-has-client={String(Boolean(props.client))}
      />
    );
  },
}));

vi.mock("@/components/cloud/CloudShareDialog", () => ({
  CloudShareDialog: (props: Record<string, unknown> & { onClose: () => void; name: string }) => {
    mocks.shareDialogProps.push(props);
    return (
      <div data-testid="mock-cloud-share-dialog" data-workspace-name={props.name}>
        <button type="button" onClick={props.onClose}>Close Share</button>
      </div>
    );
  },
}));

vi.mock("@/components/cloud/WorkspaceActions", () => ({
  WorkspaceActionItems: ({ item, run }: { item: CloudWorkspaceListItem; run: (work: () => Promise<void>) => void }) => (
    <button type="button" data-testid="mock-workspace-actions" data-workspace={item.workspace.id}
      onClick={() => run(async () => { throw { code: "COMPUTE_QUOTA_EXCEEDED" }; })}>Workspace actions</button>
  ),
  WorkspaceLifecycleDialog: (props: { request: { item: CloudWorkspaceListItem; action: string }; onClose: () => void }) => {
    mocks.lifecycleDialogProps.push(props);
    return (
      <div
        data-testid="mock-lifecycle-dialog"
        data-action={props.request.action}
        data-workspace={props.request.item.workspace.id}
      >
        <button type="button" onClick={props.onClose}>Close Lifecycle</button>
      </div>
    );
  },
}));

/** One moment for every workspace: read apart, two could differ by a millisecond and sort the other way. */
const NOW = Date.now();

function makeWorkspace(overrides: Partial<CloudWorkspaceListItem["workspace"]> = {}): CloudWorkspaceListItem {
  return {
    workspace: {
      id: "ws-1",
      orgId: "org-1",
      name: "alpha-dev",
      number: 12,
      provider: "fly",
      state: "ready",
      accessMode: "private",
      createdAt: NOW - 3_600_000,
      updatedAt: NOW - 60_000,
      lastActivityAt: NOW - 60_000,
      releaseDisposition: null,
      createdBy: "user-me",
      ownerName: "Me",
      repositories: [
        {
          identity: "github.com/acme/web",
          fullName: "acme/web",
          primary: true,
        } as never,
      ],
      launch: {
        state: "running",
        phase: "running",
        workBranch: "feat/cloud-desktop",
      } as never,
      you: { role: "manager", canApprove: true, canManageShares: true },
      sharedWith: 0,
      ...overrides,
    },
    latestOperation: null,
  };
}

function makeDashboardSession(overrides: Partial<CloudDashboardSession> = {}): CloudDashboardSession {
  return {
    id: "cloud:org-1:ws-1:sess-1",
    key: "cloud:org-1:ws-1:sess-1",
    kind: "cloud",
    orgId: "org-1",
    orgName: "Acme",
    workspaceId: "ws-1",
    workspaceName: "alpha-dev",
    sessionId: "sess-1",
    projectKey: "cloud:org-1:github.com/acme/web",
    projectName: "acme/web",
    repository: "github.com/acme/web",
    projectPath: "cloud:org-1:github.com/acme/web",
    title: "Fix desktop audio",
    created: "2026-12-12T10:00:00.000Z",
    modified: "2026-12-12T11:00:00.000Z",
    lastMessageAt: "2026-12-12T11:00:00.000Z",
    connected: true,
    stopped: false,
    fresh: true,
    reportedAt: Date.now(),
    tabs: [{ tabId: "t1", harness: "claude", title: "Main", status: "idle", requestIds: [], waitingOn: null, from: "live" }],
    ...overrides,
  } as CloudDashboardSession;
}

/** Menus open on the pointer going down, as they do for a person. */
const openMenu = (trigger: HTMLElement) => fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
const openDesktopOf = (card: HTMLElement) => {
  openMenu(within(card).getByTestId("cloud-vm-more"));
  fireEvent.click(screen.getByTestId("cloud-vm-desktop"));
};

function renderView(props?: { onOpenSettings?: (tab?: SettingsTab) => void }) {
  return render(
    <TooltipProvider>
      <CloudVmsView onOpenSettings={props?.onOpenSettings} />
    </TooltipProvider>,
  );
}

beforeEach(() => {
  mocks.accountStatus = { state: "signed-out" } as AccountStatus;
  mocks.catalog = {
    viewerUserId: "user-me",
    owner: null,
    revision: null,
    loaded: true,
    orgs: {},
    createMemory: {},
    notices: [],
  };
  mocks.dashboardSessions = [];
  mocks.desktopPaneProps.length = 0;
  mocks.shareDialogProps.length = 0;
  mocks.lifecycleDialogProps.length = 0;
  mocks.usesCatalogFeed.mockReturnValue(false);
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
});

describe("CloudVmsView", () => {
  it("renders signed-out onboarding state and routes Sign in to Account settings", () => {
    const onOpenSettings = vi.fn();
    renderView({ onOpenSettings });

    expect(screen.getByTestId("cloud-vms-signed-out")).toBeTruthy();
    expect(screen.getByText("A computer for your agents that stays on")).toBeTruthy();
    // Nothing of a list or its actions before there is an account.
    expect(screen.queryByTestId("cloud-vms-new")).toBeNull();
    expect(screen.queryByTestId("cloud-vms-more")).toBeNull();

    fireEvent.click(screen.getByTestId("cloud-vms-sign-in"));
    expect(onOpenSettings).toHaveBeenCalledWith("account");

    fireEvent.click(screen.getByTestId("cloud-vms-setup-from-empty"));
    expect(mocks.openCloudSetup).toHaveBeenCalledWith({ kind: "create" });
  });

  it("renders 0-VM empty state with New Cloud VM when compute is ready and Refresh works", () => {
    mocks.accountStatus = {
      state: "signed-in",
      identity: { name: "Alex", email: "alex@acme.dev", organization: "Acme", organizationId: "org-1" },
      organizations: [{ id: "org-1", name: "Acme", slug: "acme", role: "owner", cloud: { enabled: true, flags: {} } }],
    } as AccountStatus;

    renderView();
    const empty = screen.getByTestId("cloud-vms-empty");
    expect(empty.textContent).toContain("No cloud VMs yet");
    // One solid button: the empty page's own.
    expect(screen.queryByTestId("cloud-vms-new")).toBeNull();

    fireEvent.click(screen.getByTestId("cloud-vms-empty-primary"));
    expect(mocks.openNewCloudWorkspace).toHaveBeenCalledWith(true);

    openMenu(screen.getByTestId("cloud-vms-more"));
    fireEvent.click(screen.getByTestId("cloud-vms-refresh"));
    expect(mocks.refreshCloudCatalog).toHaveBeenCalledWith("org-1");
  });

  it("renders 0-VM empty state with Set up Cloud VMs when compute is not finished", () => {
    mocks.accountStatus = {
      state: "signed-in",
      identity: { name: "Alex", email: "alex@acme.dev", organization: "Beta", organizationId: "org-beta" },
      organizations: [{ id: "org-beta", name: "Beta", slug: "beta", role: "owner", cloud: { enabled: false, flags: {} } }],
    } as AccountStatus;

    renderView();
    const primary = screen.getByTestId("cloud-vms-empty-primary");
    expect(primary.textContent).toContain("Set up cloud VMs");

    fireEvent.click(primary);
    expect(mocks.openCloudSetup).toHaveBeenCalledWith({ kind: "resume", organizationId: "org-beta" });
  });

  it("says how the VMs stand in one line, and narrows to one organization", () => {
    mocks.accountStatus = {
      state: "signed-in",
      identity: { name: "Alex", email: "alex@acme.dev", organization: "Acme", organizationId: "org-1" },
      organizations: [
        { id: "org-1", name: "Acme", slug: "acme", role: "owner", cloud: { enabled: true, flags: {} } },
        { id: "org-2", name: "Labs", slug: "labs", role: "member", cloud: { enabled: true, flags: {} } },
      ],
    } as AccountStatus;

    const runningMine = makeWorkspace({ id: "ws-1", orgId: "org-1", name: "alpha-dev", state: "ready", accessMode: "private" });
    const sharedRunning = makeWorkspace({
      id: "ws-2",
      orgId: "org-1",
      name: "shared-staging",
      number: 19,
      state: "ready",
      accessMode: "organization",
      createdBy: "user-teammate",
      ownerName: "Sam",
      sharedWith: 2,
      you: { role: "driver", canApprove: true },
    });
    const suspendedOtherOrg = makeWorkspace({
      id: "ws-3",
      orgId: "org-2",
      name: "labs-sandbox",
      number: 4,
      state: "suspended",
      accessMode: "private",
    });

    mocks.catalog.orgs = {
      "org-1": { orgId: "org-1", workspaces: [runningMine, sharedRunning], repositories: null, repositoriesAt: null, quota: null, fetchedAt: Date.now(), source: "live", error: null, sessions: {} },
      "org-2": { orgId: "org-2", workspaces: [suspendedOtherOrg], repositories: null, repositoriesAt: null, quota: null, fetchedAt: Date.now(), source: "live", error: null, sessions: {} },
    };
    mocks.dashboardSessions = [
      makeDashboardSession({ key: "cloud:org-1:ws-1:s1", workspaceId: "ws-1", orgId: "org-1" }),
      makeDashboardSession({ key: "cloud:org-1:ws-1:s2", workspaceId: "ws-1", orgId: "org-1", modified: "2026-12-12T12:00:00.000Z" }),
    ];

    renderView();

    expect(screen.getByTestId("cloud-vms-summary").textContent).toContain("2 running, 1 stopped.");
    expect(screen.getByTestId("cloud-vms-view").textContent).not.toContain("—");
    // Three are read, not searched.
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(screen.queryByTestId("cloud-vms-filters")).toBeNull();
    expect(screen.getAllByTestId("cloud-vm-card")).toHaveLength(3);
    const metas = screen.getAllByTestId("cloud-vm-meta").map((meta) => meta.textContent);
    expect(metas).toContain("You · Acme · acme/web · feat/cloud-desktop");
    expect(metas).toContain("Sam · shared in Acme · acme/web · feat/cloud-desktop");

    expect(document.querySelectorAll("select")).toHaveLength(0);
    fireEvent.click(screen.getByTestId("cloud-vms-org-scope"));
    fireEvent.click(screen.getByRole("option", { name: "Labs" }));
    expect(screen.getAllByTestId("cloud-vm-card").map((el) => el.getAttribute("data-workspace"))).toEqual(["ws-3"]);
  });

  it("counts a waking VM as starting, and says how long it has been", () => {
    mocks.accountStatus = {
      state: "signed-in",
      identity: { name: "Alex", email: "alex@acme.dev", organization: "Acme", organizationId: "org-1" },
      organizations: [{ id: "org-1", name: "Acme", role: "owner", cloud: { enabled: true, flags: {} } }],
    } as unknown as AccountStatus;
    const resuming = (id: string, state: "suspended" | "ready") => ({
      ...makeWorkspace({ id, name: id, state, launch: null as never }),
      latestOperation: { id: `op-${id}`, workspaceId: id, type: "create", action: "resume", state: "running", stage: "connecting-relay", createdAt: Date.now() - 252_000 } as never,
    });
    mocks.catalog.orgs = {
      "org-1": { orgId: "org-1", workspaces: [makeWorkspace({ id: "ws-up" }), resuming("ws-waking", "suspended"), resuming("ws-almost", "ready"), makeWorkspace({ id: "ws-off", state: "suspended", launch: null as never })],
        repositories: null, repositoriesAt: null, quota: null, fetchedAt: Date.now(), source: "live", error: null, sessions: {} },
    };
    renderView();
    expect(screen.getByTestId("cloud-vms-summary").textContent).toContain("1 running, 2 starting, 1 stopped.");
    const pill = screen.getAllByTestId("cloud-vm-status-pill").find((state) => state.textContent?.startsWith("Waking"))!;
    expect(pill.textContent).toMatch(/^Waking · 4m 1[23]s$/);
    expect(pill.title).toBe("The machine is on. Waiting for TerminalX on it to connect. This is taking longer than usual.");
  });

  it("names the VM and the organization that is out of compute, and offers what can be done", async () => {
    mocks.accountStatus = {
      state: "signed-in",
      identity: { name: "Alex", email: "alex@acme.dev", organization: "Acme", organizationId: "org-1" },
      organizations: [
        { id: "org-1", name: "Acme", role: "owner", cloud: { enabled: true, flags: {} } },
        { id: "org-2", name: "Labs", role: "owner", cloud: { enabled: true, flags: {} } },
      ],
    } as unknown as AccountStatus;
    const org = (orgId: string, workspaces: CloudWorkspaceListItem[]) => ({ orgId, workspaces, repositories: null, repositoriesAt: null, quota: null, fetchedAt: Date.now(), source: "live" as const, error: null, sessions: {} });
    mocks.catalog.orgs = {
      "org-1": org("org-1", [makeWorkspace({ id: "ws-up" })]),
      "org-2": org("org-2", [makeWorkspace({ id: "ws-off", orgId: "org-2", name: "beta-dev", number: undefined, state: "suspended", launch: null as never })]),
    };
    mocks.resumeCloudWorkspace.mockRejectedValueOnce({ code: "COMPUTE_QUOTA_EXCEEDED" });
    renderView();
    fireEvent.click(screen.getByRole("button", { name: "Wake beta-dev" }));
    const banner = await screen.findByTestId("compute-quota-exceeded-banner");
    expect(banner.textContent).toContain("beta-dev can't start: Labs has used the TerminalX compute included in this billing period.");
    expect(within(banner).getByRole("button", { name: "View billing" })).toBeTruthy();
    expect(within(banner).getByRole("button", { name: "Connect your own provider" })).toBeTruthy();
    expect(screen.queryByTestId("cloud-vms-error")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByTestId("compute-quota-exceeded-banner")).toBeNull();
  });

  describe("a VM that needs attention", () => {
    const failed = (overrides: Partial<CloudWorkspaceListItem["workspace"]> = {}) => makeWorkspace({
      id: "ws-failed", name: "beta-dev", state: "suspended",
      launch: { state: "failed", phase: "failed", category: "agent-unavailable", workBranch: "feat/beta" } as never, ...overrides,
    });
    const show = (...workspaces: CloudWorkspaceListItem[]) => {
      mocks.accountStatus = {
        state: "signed-in",
        identity: { name: "Alex", email: "alex@acme.dev", organization: "Acme", organizationId: "org-1" },
        organizations: [{ id: "org-1", name: "Acme", role: "owner", cloud: { enabled: true, flags: {} } }],
      } as unknown as AccountStatus;
      mocks.catalog.orgs = {
        "org-1": { orgId: "org-1", workspaces, repositories: null, repositoriesAt: null, quota: null, fetchedAt: Date.now(), source: "live", error: null, sessions: {} },
      };
      mocks.dashboardSessions = [];
      renderView();
      return (id: string) => screen.getAllByTestId("cloud-vm-card").find((card) => card.dataset.workspace === id)!;
    };

    it("says why on its card, with what to do about it, and nothing on the others", () => {
      const card = show(failed(), makeWorkspace({ id: "ws-up" }));
      const reason = within(card("ws-failed")).getByTestId("cloud-row-attention");
      expect(reason.textContent).toContain("The agent is not installed in the VM image.");
      expect(within(reason).getByRole("button", { name: "Open session" }).title).toContain("choose an agent available in the VM image");
      expect(within(card("ws-up")).queryByTestId("cloud-row-attention")).toBeNull();
    });

    it("opens the VM itself when it has no chat, never the form that would create another one", () => {
      const card = show(failed());
      fireEvent.click(within(card("ws-failed")).getByTestId("cloud-vm-open-chat"));
      expect(mocks.selectCloudWorkspace).toHaveBeenCalledWith("cloud:org-1:ws-failed");
      expect(mocks.startCloudSessionIn).not.toHaveBeenCalled();
    });

    it("keeps its reason from someone it is not shared with", () => {
      const card = show(failed({ you: { role: "none", canApprove: false, canManageShares: false } as never }));
      expect(within(card("ws-failed")).queryByTestId("cloud-row-attention")).toBeNull();
    });
  });

  it("tells organizations with the same name apart in the scope list and on a shared card", () => {
    mocks.accountStatus = {
      state: "signed-in",
      identity: { name: "Alex", email: "alex@acme.dev", organization: "Demo", organizationId: "org-1" },
      organizations: [
        { id: "org-1", name: "Demo", slug: "demo", role: "owner", cloud: { enabled: true, flags: {} } },
        { id: "org-2", name: "Demo", slug: "demo-2", role: "member", cloud: { enabled: true, flags: {} } },
        { id: "org-3", name: "Labs", slug: "labs", role: "member", cloud: { enabled: true, flags: {} } },
      ],
    } as AccountStatus;
    const shared = makeWorkspace({ id: "ws-2", orgId: "org-2", name: "shared-staging", state: "ready", accessMode: "organization", createdBy: "user-teammate", ownerName: "Sam", sharedWith: 2, you: { role: "driver", canApprove: true } });
    mocks.catalog.orgs = {
      "org-2": { orgId: "org-2", workspaces: [shared], repositories: null, repositoriesAt: null, quota: null, fetchedAt: Date.now(), source: "live", error: null, sessions: {} },
    };

    renderView();

    expect(screen.getByTestId("cloud-vm-card").textContent).toContain("Sam · shared in Demo · demo-2");
    fireEvent.click(screen.getByTestId("cloud-vms-org-scope"));
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual(["All organizations", "Demo · demo", "Demo · demo-2", "Labs"]);
    fireEvent.click(screen.getByRole("option", { name: "Demo · demo" }));
    expect(screen.getByText("No cloud VMs in Demo · demo")).toBeTruthy();
  });

  it("keeps the cards where they are while the pointer or the keyboard is on them, and sorts them once it leaves", () => {
    mocks.accountStatus = {
      state: "signed-in",
      identity: { name: "Alex", email: "alex@acme.dev", organization: "Acme", organizationId: "org-1" },
      organizations: [{ id: "org-1", name: "Acme", slug: "acme", role: "owner", cloud: { enabled: true, flags: {} } }],
    } as AccountStatus;
    const show = (first: "ready" | "suspended", second: "ready" | "suspended") => {
      mocks.catalog = { ...mocks.catalog, orgs: { "org-1": { orgId: "org-1", workspaces: [
        makeWorkspace({ id: "ws-1", name: "alpha", state: first }), makeWorkspace({ id: "ws-2", name: "beta", state: second }),
      ], repositories: null, repositoriesAt: null, quota: null, fetchedAt: Date.now(), source: "live", error: null, sessions: {} } } } as CloudCatalogState;
    };
    const cards = () => screen.getAllByTestId("cloud-vm-card").map((card) => card.getAttribute("data-workspace"));
    show("ready", "suspended");
    const view = renderView();
    const again = () => view.rerender(<TooltipProvider><CloudVmsView /></TooltipProvider>);
    expect(cards()).toEqual(["ws-1", "ws-2"]);

    fireEvent.pointerEnter(screen.getByTestId("cloud-vms-list"));
    show("suspended", "ready");
    again();
    // The card says its new state where it is.
    expect(cards()).toEqual(["ws-1", "ws-2"]);
    expect(within(screen.getAllByTestId("cloud-vm-card")[0]).getByText("Stopped")).toBeTruthy();
    fireEvent.pointerLeave(screen.getByTestId("cloud-vms-list"));
    expect(cards()).toEqual(["ws-2", "ws-1"]);
  });

  it("offers a search and a filter once there are more VMs than one reads, with only the states there are", () => {
    mocks.accountStatus = {
      state: "signed-in",
      identity: { name: "Alex", email: "alex@acme.dev", organization: "Acme", organizationId: "org-1" },
      organizations: [{ id: "org-1", name: "Acme", slug: "acme", role: "owner", cloud: { enabled: true, flags: {} } }],
    } as AccountStatus;
    const many = [
      makeWorkspace({ id: "ws-oauth", name: "beta-api", launch: { state: "running", phase: "running", workBranch: "fix/oauth" } as never }),
      makeWorkspace({ id: "ws-shared", name: "shared-staging", accessMode: "organization", createdBy: "user-teammate", ownerName: "Sam", sharedWith: 2, you: { role: "driver", canApprove: true } }),
      ...Array.from({ length: 7 }, (_, index) => makeWorkspace({ id: `ws-${index}`, name: `box-${index}`, state: "suspended" })),
    ];
    mocks.catalog.orgs = {
      "org-1": { orgId: "org-1", workspaces: many, repositories: null, repositoriesAt: null, quota: null, fetchedAt: Date.now(), source: "live", error: null, sessions: {} },
    };
    renderView();
    const shown = () => screen.getAllByTestId("cloud-vm-card").map((el) => el.getAttribute("data-workspace"));
    const search = screen.getByRole("searchbox", { name: "Search cloud VMs" });
    expectNoAutocorrect(search);
    fireEvent.change(search, { target: { value: "oauth" } });
    expect(shown()).toEqual(["ws-oauth"]);
    fireEvent.change(search, { target: { value: "" } });

    const pick = (id: string) => {
      openMenu(screen.getByTestId("cloud-vms-filters"));
      fireEvent.click(screen.getByTestId(`cloud-vms-filter-${id}`));
    };
    openMenu(screen.getByTestId("cloud-vms-filters"));
    // Nothing is starting, so nothing offers to show it.
    expect(screen.queryByTestId("cloud-vms-filter-starting")).toBeNull();
    fireEvent.click(screen.getByTestId("cloud-vms-filter-running"));
    expect(shown().sort()).toEqual(["ws-oauth", "ws-shared"]);
    pick("shared");
    expect(shown()).toEqual(["ws-shared"]);
    pick("suspended");
    expect(shown()).toHaveLength(7);
    fireEvent.click(screen.getByRole("button", { name: "Remove filter: Stopped" }));
    expect(shown()).toHaveLength(9);
  });

  it("opens a VM's chat from its row, its desktop from its menu, and shares, stops and wakes it in place", async () => {
    mocks.accountStatus = {
      state: "signed-in",
      identity: { name: "Alex", email: "alex@acme.dev", organization: "Acme", organizationId: "org-1" },
      organizations: [{ id: "org-1", name: "Acme", slug: "acme", role: "owner", cloud: { enabled: true, flags: {} } }],
    } as AccountStatus;

    const runningVm = makeWorkspace({ id: "ws-1", name: "alpha-dev", state: "ready" });
    const suspendedVm = makeWorkspace({ id: "ws-2", name: "sleepy-box", state: "suspended" });

    mocks.catalog.orgs = {
      "org-1": {
        orgId: "org-1",
        workspaces: [runningVm, suspendedVm],
        repositories: null,
        repositoriesAt: null,
        quota: null,
        fetchedAt: Date.now(),
        source: "live",
        error: null,
        sessions: {},
      },
    };
    mocks.dashboardSessions = [
      makeDashboardSession({ key: "cloud:org-1:ws-1:older", workspaceId: "ws-1", lastMessageAt: "2026-12-12T10:00:00.000Z" }),
      makeDashboardSession({ key: "cloud:org-1:ws-1:newest", workspaceId: "ws-1", lastMessageAt: "2026-12-12T13:00:00.000Z" }),
    ];

    renderView();

    const cards = screen.getAllByTestId("cloud-vm-card");
    const runningCard = cards[0];
    const suspendedCard = cards[1];

    // Open Chat on VM with sessions -> opens newest session
    fireEvent.click(within(runningCard).getByRole("button", { name: "Open #12 · alpha-dev" }));
    expect(mocks.selectCloudSession).toHaveBeenCalledWith("cloud:org-1:ws-1:newest");

    // Open Chat on VM with 0 sessions -> opens structured NewSessionView composer for its project
    fireEvent.click(within(suspendedCard).getByTestId("cloud-vm-open-chat"));
    expect(mocks.startCloudSessionIn).toHaveBeenCalledWith("cloud:org-1:github.com/acme/web");

    // Desktop button opens inline drawer and retains connection
    openDesktopOf(runningCard);
    expect(screen.getByTestId("cloud-vm-desktop-drawer")).toBeTruthy();
    expect(mocks.retainCloudConnection).toHaveBeenCalledWith({ orgId: "org-1", workspaceId: "ws-1" }, "connect");
    await waitFor(() => {
      expect(screen.getByTestId("mock-cloud-desktop-pane").getAttribute("data-has-client")).toBe("true");
    });

    // Open Chat + Desktop side-by-side button
    fireEvent.click(screen.getByTestId("cloud-vm-open-side-by-side"));
    expect(screen.queryByTestId("cloud-vm-desktop-drawer")).toBeNull();
    expect(mocks.selectCloudSession).toHaveBeenLastCalledWith("cloud:org-1:ws-1:newest");
    expect(mocks.setPrefs).toHaveBeenCalledWith({ panelOpen: true });
    expect(mocks.showPanelTab).toHaveBeenCalledWith("computer");
    expect(mocks.openCloudDesktop).toHaveBeenCalled();
    expect(mocks.leaseRelease).toHaveBeenCalled();

    // Share button opens CloudShareDialog directly
    fireEvent.click(within(runningCard).getByTestId("cloud-vm-share"));
    expect(screen.getByTestId("mock-cloud-share-dialog").getAttribute("data-workspace-name")).toBe("alpha-dev");
    fireEvent.click(screen.getByRole("button", { name: "Close Share" }));
    expect(screen.queryByTestId("mock-cloud-share-dialog")).toBeNull();

    // Stop button opens WorkspaceLifecycleDialog with action="stop"
    fireEvent.click(within(runningCard).getByTestId("cloud-vm-stop"));
    expect(screen.getByTestId("mock-lifecycle-dialog").getAttribute("data-action")).toBe("stop");
    expect(screen.getByTestId("mock-lifecycle-dialog").getAttribute("data-workspace")).toBe("ws-1");
    fireEvent.click(screen.getByRole("button", { name: "Close Lifecycle" }));

    // Wake button on suspended VM calls resumeCloudWorkspace
    await act(async () => {
      fireEvent.click(within(suspendedCard).getByTestId("cloud-vm-wake"));
    });
    expect(mocks.resumeCloudWorkspace).toHaveBeenCalledWith(suspendedVm);

    // Wake & Desktop button on suspended VM resumes VM and opens inline desktop drawer
    mocks.resumeCloudWorkspace.mockClear();
    let woken!: () => void;
    mocks.resumeCloudWorkspace.mockImplementationOnce(() => new Promise<undefined>((resolve) => { woken = () => resolve(undefined); }));
    openMenu(within(suspendedCard).getByTestId("cloud-vm-more"));
    await act(async () => {
      fireEvent.click(screen.getByTestId("cloud-vm-desktop"));
    });
    expect(mocks.resumeCloudWorkspace).toHaveBeenCalledWith(suspendedVm);
    expect(screen.getByTestId("cloud-vm-desktop-drawer")).toBeTruthy();
    expect(screen.getByTestId("cloud-vm-desktop-status").textContent).toBe("Waking");
    // Nothing wakes it any more: it is stopped, and says so.
    await act(async () => woken());
    expect(screen.getByTestId("cloud-vm-desktop-status").textContent).toBe("Stopped");
    // Its own dialog role must not keep Escape from closing it.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("cloud-vm-desktop-drawer")).toBeNull();
    openMenu(within(suspendedCard).getByTestId("cloud-vm-more"));
    await act(async () => { fireEvent.click(screen.getByTestId("cloud-vm-desktop")); });
    fireEvent.click(screen.getByTestId("cloud-vm-desktop-close"));
    expect(screen.queryByTestId("cloud-vm-desktop-drawer")).toBeNull();
  });

  it("says who can wake a stopped VM to someone who cannot, and offers another try beside a desktop that did not wake", async () => {
    mocks.accountStatus = {
      state: "signed-in",
      identity: { name: "Alex", email: "alex@acme.dev", organization: "Acme", organizationId: "org-1" },
      organizations: [{ id: "org-1", name: "Acme", slug: "acme", role: "owner", cloud: { enabled: true, flags: {} } }],
    } as AccountStatus;

    const viewerSuspended = makeWorkspace({
      id: "ws-viewer",
      name: "viewer-vm",
      state: "suspended",
      authority: "participate",
      you: { role: "viewer", canApprove: false },
    });
    const managerSuspended = makeWorkspace({
      id: "ws-mgr",
      name: "mgr-vm",
      state: "suspended",
      authority: "manage",
      you: { role: "manager", canApprove: true },
    });

    mocks.catalog.orgs = {
      "org-1": {
        orgId: "org-1",
        workspaces: [viewerSuspended, managerSuspended],
        repositories: null,
        repositoriesAt: null,
        quota: null,
        fetchedAt: Date.now(),
        source: "live",
        error: null,
        sessions: {},
      },
    };

    renderView();
    const cards = screen.getAllByTestId("cloud-vm-card");
    const viewerCard = cards.find((el) => el.getAttribute("data-workspace") === "ws-viewer")!;
    const mgrCard = cards.find((el) => el.getAttribute("data-workspace") === "ws-mgr")!;

    expect(within(viewerCard).queryByTestId("cloud-vm-wake")).toBeNull();
    openMenu(within(viewerCard).getByTestId("cloud-vm-more"));
    const viewerDesktop = screen.getByTestId("cloud-vm-desktop");
    expect(viewerDesktop.getAttribute("aria-disabled")).toBe("true");
    expect(viewerDesktop.textContent).toContain("Only its managers can wake a stopped VM.");
    fireEvent.keyDown(viewerDesktop, { key: "Escape" });

    // Manager wake failure surfaces inside drawer with Retry instead of sticking on Waking...
    mocks.resumeCloudWorkspace.mockRejectedValueOnce({ code: "cloud_provider_unavailable" }).mockResolvedValueOnce(undefined);
    openMenu(within(mgrCard).getByTestId("cloud-vm-more"));
    await act(async () => {
      fireEvent.click(screen.getByTestId("cloud-vm-desktop"));
    });
    expect(screen.getByTestId("cloud-vm-desktop-status").textContent).toBe("Could not wake");
    const drawerError = screen.getByTestId("cloud-vm-desktop-error");
    expect(screen.getByTestId("cloud-vm-desktop-backdrop").className).not.toContain("bg-black/25");

    await act(async () => {
      fireEvent.click(within(drawerError).getByRole("button", { name: "Try again" }));
    });
    expect(mocks.resumeCloudWorkspace).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId("cloud-vm-desktop-error")).toBeNull();
  });

  it("refreshes through the feed when it is in use, and closes the desktop of a VM that is gone", async () => {
    mocks.accountStatus = {
      state: "signed-in",
      identity: { name: "Alex", email: "alex@acme.dev", organization: "Acme", organizationId: "org-1" },
      organizations: [{ id: "org-1", name: "Acme", slug: "acme", role: "owner", cloud: { enabled: true, flags: {} } }],
    } as AccountStatus;
    const vm = makeWorkspace({ id: "ws-1", name: "alpha-dev", state: "ready" });
    mocks.catalog.orgs = {
      "org-1": { orgId: "org-1", workspaces: [vm], repositories: null, repositoriesAt: null, quota: null, fetchedAt: Date.now(), source: "live", error: null, sessions: {} },
    };
    mocks.usesCatalogFeed.mockReturnValue(true);

    const view = renderView();

    // Refresh routes through refreshCloudFeed when feed is active.
    await act(async () => {
      openMenu(screen.getByTestId("cloud-vms-more"));
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("cloud-vms-refresh"));
    });
    expect(mocks.refreshCloudFeed).toHaveBeenCalledTimes(1);
    expect(mocks.refreshCloudCatalog).not.toHaveBeenCalled();

    // Open desktop drawer, then remove VM from catalog -> drawer closes automatically.
    openDesktopOf(screen.getByTestId("cloud-vm-card"));
    expect(screen.getByTestId("cloud-vm-desktop-drawer")).toBeTruthy();
    mocks.catalog = { ...mocks.catalog, orgs: { "org-1": { ...mocks.catalog.orgs["org-1"], workspaces: [] } } };
    view.rerender(<TooltipProvider><CloudVmsView /></TooltipProvider>);
    await waitFor(() => expect(screen.queryByTestId("cloud-vm-desktop-drawer")).toBeNull());
  });

  it("passes the selected organizationId to openNewCloudWorkspace when scoped to a specific organization", () => {
    mocks.accountStatus = {
      state: "signed-in",
      identity: { name: "Alex", email: "alex@acme.dev", organization: "Acme", organizationId: "org-1" },
      organizations: [
        { id: "org-1", name: "Acme", slug: "acme", role: "owner", cloud: { enabled: true, flags: {} } },
        { id: "org-2", name: "Labs", slug: "labs", role: "owner", cloud: { enabled: true, flags: {} } },
      ],
    } as AccountStatus;

    renderView();
    fireEvent.click(screen.getByTestId("cloud-vms-org-scope"));
    fireEvent.click(screen.getByRole("option", { name: "Labs" }));
    fireEvent.click(screen.getByTestId("cloud-vms-empty-primary"));
    expect(mocks.openNewCloudWorkspace).toHaveBeenCalledWith(true, { organizationId: "org-2" });
  });
});

it("opens the chat that waits for an answer, on its waiting tab, before a newer one", () => {
  mocks.accountStatus = {
    state: "signed-in",
    identity: { name: "Alex", email: "alex@acme.dev", organization: "Acme", organizationId: "org-1" },
    organizations: [{ id: "org-1", name: "Acme", slug: "acme", role: "owner", cloud: { enabled: true, flags: {} } }],
  } as AccountStatus;
  mocks.catalog = {
    ...mocks.catalog,
    orgs: { "org-1": { orgId: "org-1", workspaces: [makeWorkspace()], repositories: null, repositoriesAt: null, quota: null, fetchedAt: Date.now(), source: "live", error: null, sessions: {} } as never },
  };
  const tabOf = (tabId: string, status: "idle" | "waiting") => ({ tabId, harness: "claude", title: null, status, requestIds: [], waitingOn: null, from: "live" }) as never;
  mocks.dashboardSessions = [
    makeDashboardSession({ key: "cloud:org-1:ws-1:asks", lastMessageAt: "2026-12-12T10:00:00.000Z", tabs: [tabOf("t1", "idle"), tabOf("t2", "waiting")] }),
    makeDashboardSession({ key: "cloud:org-1:ws-1:newer", lastMessageAt: "2026-12-12T13:00:00.000Z" }),
  ];
  renderView();
  fireEvent.click(screen.getAllByTestId("cloud-vm-open-chat")[0]);
  expect(mocks.selectCloudSession).toHaveBeenCalledWith("cloud:org-1:ws-1:asks");
  expect(mocks.selectSessionTab).toHaveBeenCalledWith("cloud:org-1:ws-1:asks", { kind: "agent", id: "t2" });
});

describe("what the page says about the list itself", () => {
  const signIn = () => {
    mocks.accountStatus = {
      state: "signed-in",
      identity: { name: "Alex", email: "alex@acme.dev", organization: "Acme", organizationId: "org-1" },
      organizations: [{ id: "org-1", name: "Acme", role: "owner", cloud: { enabled: true, flags: {} } }],
    } as unknown as AccountStatus;
  };
  const org = (overrides: object) => ({ orgId: "org-1", workspaces: [], repositories: null, repositoriesAt: null, quota: null, fetchedAt: null, source: "cache", error: null, sessions: {}, ...overrides }) as never;

  it("does not say there are no VMs while it has not heard yet", () => {
    signIn();
    mocks.catalog = { ...mocks.catalog, orgs: { "org-1": org({}) } };
    renderView();
    expect(screen.getByTestId("cloud-vms-loading")).toBeTruthy();
    expect(screen.queryByTestId("cloud-vms-empty")).toBeNull();
  });

  it("says which organization could not be read, keeps its VMs, and offers another try", () => {
    signIn();
    mocks.catalog = { ...mocks.catalog, orgs: { "org-1": org({ workspaces: [makeWorkspace()], fetchedAt: 1, error: "cloud_workspace_unavailable" }) } };
    renderView();
    const notice = screen.getByText("Acme could not be updated").closest<HTMLElement>("[role=status]")!;
    expect(notice.textContent).toContain("The cloud service did not answer. Its VMs are shown as they were.");
    expect(screen.getAllByTestId("cloud-vm-card")).toHaveLength(1);
    fireEvent.click(within(notice).getByRole("button", { name: "Try again" }));
    expect(mocks.refreshCloudCatalog).toHaveBeenCalledWith("org-1");
  });

  it("says that the organization is out of compute when an action from the row's menu is refused for it", async () => {
    signIn();
    mocks.catalog = { ...mocks.catalog, orgs: { "org-1": org({ workspaces: [makeWorkspace({ state: "suspended", launch: null as never })], fetchedAt: 1, source: "live" }) } };
    renderView();
    openMenu(screen.getByTestId("cloud-vm-more"));
    await act(async () => { fireEvent.click(screen.getByTestId("mock-workspace-actions")); });
    expect(screen.getByTestId("compute-quota-exceeded-banner").textContent).toContain("alpha-dev can't start");
  });
});
