import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceConnectionState } from "@terminalx/portable/workspace";
import type { AccountStatus, CloudProviderSummary, CloudWorkspaceListItem, CloudWorkspaceQuota } from "@/lib/api";

// CS-13 subset (PRO-61): `+` on a cloud project. Reuse the latest running
// workspace, else wake a stopped one exactly once, else create one only after
// a cost confirmation; then `session.create` on the runtime, with a worktree
// when the local preference asks, and select the new session.

const mocks = vi.hoisted(() => ({
  api: {
    cloudProviders: vi.fn(),
    cloudWorkspacePreflight: vi.fn(),
    cloudWorkspaceSetup: vi.fn(),
    cloudWorkspaceQuote: vi.fn(),
    cloudWorkspaceCreate: vi.fn(),
    cloudWorkspaceResume: vi.fn(),
    cloudWorkspaces: vi.fn(),
    cloudWorkspaceRepositories: vi.fn(),
    cloudAgentPurgeWorkspace: vi.fn(),
    cloudCatalogLoad: vi.fn(),
    cloudCatalogSave: vi.fn(),
  },
  workspaceConnection: vi.fn(),
  invoke: vi.fn(),
  status: null as unknown as AccountStatus,
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => undefined) }));
vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  api: mocks.api,
  workspaceConnection: mocks.workspaceConnection,
  hasWorkspaceConnection: () => true,
  closeWorkspaceConnection: vi.fn(),
}));
vi.mock("@/lib/account", () => ({
  useAccount: () => ({ status: mocks.status, ready: true, busy: false }),
  getAccount: () => ({ status: mocks.status, ready: true, busy: false }),
  subscribeAccount: () => () => undefined,
  refreshAccount: vi.fn(),
}));

const flow = await import("./cloudNewSession");
const { workspaceOpenable } = await import("@/components/layout/cloud/CloudProjectRows");
const catalog = await import("./cloudCatalog");
const connections = await import("./cloudConnections");
const cloudSessions = await import("./cloudSessions");
const sessions = await import("./sessions");
const { resetCloudAgents } = await import("./cloudAgents");
const { DESCRIPTORS, learnDescriptors } = await import("@/test/cloudProviderDescriptors");
const { rememberCloudProviders } = await import("./cloudProviders");

const ORG = "org-a";
const connected: WorkspaceConnectionState = { state: "connected", runtimeGeneration: 1, runtimeVersion: "1", capabilities: ["session/1", "session/2", "session-repository/1"], authority: "manage" };

/** A runtime: session.create makes a session with one tab. */
function fakeRuntime(workspaceId: string, initial: WorkspaceConnectionState) {
  const listeners = new Set<(state: WorkspaceConnectionState) => void>();
  let current = initial;
  let next = 0;
  const created: Record<string, unknown>[] = [];
  const client = {
    get connection() {
      return current;
    },
    onState: (listener: (state: WorkspaceConnectionState) => void) => {
      listeners.add(listener);
      listener(current);
      return () => listeners.delete(listener);
    },
    hasCapability: (capability: string) => current.state === "connected" && current.capabilities.includes(capability),
    createAgentTab: vi.fn(async (params: Record<string, unknown>) => {
      created.push(params);
      next++;
      const sessionId = `${workspaceId}-s${next}`;
      const tabId = `${workspaceId}-t${next}`;
      return {
        sessionId,
        tabId,
        tab: { sessionId, tabId, title: null, harness: String(params.agent), model: "", effort: null, permissionMode: "bypassPermissions", status: "in_progress", process: "running", pendingPermissions: [], followUps: [], lastSeq: 0, created: "2026-09-30T10:00:00.000Z", modified: "2026-09-30T10:00:00.000Z" },
      };
    }),
    listSessions: vi.fn(async () =>
      created.map((params, index) => ({ id: `${workspaceId}-s${index + 1}`, projectPath: "/workspace", cwd: "/workspace", title: String(params.title ?? ""), created: "2026-09-30T10:00:00.000Z", modified: "2026-09-30T10:00:00.000Z", archived: false, pinned: false, tabs: [] })),
    ),
    listAgentTabs: vi.fn(async () => []),
    onSessions: () => () => undefined,
    onNotification: () => () => undefined,
    nudgeMailbox: vi.fn(async () => undefined),
  };
  return {
    connection: { target: { kind: "cloud", organizationId: ORG, workspaceId }, client, activate: vi.fn(async () => set(connected)), close: vi.fn() },
    created,
    set,
  };
  function set(state: WorkspaceConnectionState) {
    current = state;
    for (const listener of [...listeners]) listener(state);
  }
}

const runtimes = new Map<string, ReturnType<typeof fakeRuntime>>();

function item(id: string, fields: Record<string, unknown> = {}): CloudWorkspaceListItem {
  return {
    workspace: { id, orgId: ORG, name: id, provider: "box", state: "ready", accessMode: "private", createdAt: 1, updatedAt: 10, releaseDisposition: null, ...fields },
    latestOperation: null,
  } as CloudWorkspaceListItem;
}

const api = { identity: "github.com/acme/api", fullName: "acme/api", cloneUrl: "https://github.com/acme/api.git", targetDirectory: "api", primary: true };

function signIn() {
  mocks.status = {
    state: "signed-in",
    identity: { name: "A", email: "a@example.com", organization: "Acme", organizationId: ORG },
    expiresAt: null,
    lastError: null,
    context: { scope: "s", revision: "s:1" },
    organizations: [{ id: ORG, name: "Acme", role: "admin", isPersonal: false, cloud: { enabled: true, flags: {} } }],
  };
}

async function place(workspaces: CloudWorkspaceListItem[], quota: CloudWorkspaceQuota | null = { used: workspaces.length, limit: 2 }) {
  await catalog.ingestCloudList({ workspaces, quota }, ORG);
}

function project(identity: string, blank: string[] = []) {
  const org = catalog.getCloudCatalog().orgs[ORG];
  return catalog.placeCloudProjects(org, {}, { blank }).projects.find((p) => p.identity === identity)!;
}

const request = { agent: "claude", model: "opus", effort: null, mode: "bypassPermissions", prompt: "Fix the login redirect\nand add a test", useWorktree: true };

beforeEach(() => {
  signIn();
  runtimes.clear();
  for (const fn of Object.values(mocks.api)) fn.mockReset();
  mocks.invoke.mockReset().mockResolvedValue(undefined);
  mocks.api.cloudAgentPurgeWorkspace.mockResolvedValue({ removed: false, unsentCommands: 0, cachedTabs: 0 });
  mocks.workspaceConnection.mockReset().mockImplementation(async (target: { workspaceId: string }, activation: string) => {
    let runtime = runtimes.get(target.workspaceId);
    if (!runtime) {
      const listed = catalog.findCloudWorkspace(catalog.getCloudCatalog(), ORG, target.workspaceId);
      const stopped = listed?.workspace.state === "suspended";
      runtimes.set(target.workspaceId, (runtime = fakeRuntime(target.workspaceId, stopped && activation !== "wake" ? { state: "suspended" } : { state: "connecting", attempt: 1 })));
      // The native side resumes a stopped workspace on a wake attach, then the runtime connects.
      if (!stopped || activation === "wake") queueMicrotask(() => runtime!.set(connected));
    }
    return runtime.connection;
  });
  mocks.api.cloudProviders.mockResolvedValue({ providers: [{ id: "box", displayName: "Box", availability: "available" }] });
  mocks.api.cloudWorkspacePreflight.mockResolvedValue({ ready: true, checks: [] });
  mocks.api.cloudWorkspaceSetup.mockResolvedValue({ defaults: { sourceId: "s", locationId: "l", machineClassId: "m", idleSuspendMinutes: 30, retentionDays: 7, networkPolicy: "open" } });
  mocks.api.cloudWorkspaceQuote.mockResolvedValue({
    id: "quote-1",
    currency: "USD",
    pricing: "provider-rate",
    activeHourlyMicros: 120_000,
    estimatedSuspendedMonthlyMicros: 2_000_000,
    configuration: { machineClassLabel: "Small", vcpu: 2, memoryMiB: 4096, locationLabel: "Frankfurt", idleSuspendMinutes: 30 },
  });
  cloudSessions.bootCloudSessions();
});

afterEach(() => {
  connections.resetCloudConnections();
  cloudSessions.resetCloudSessions();
  catalog.resetCloudCatalog();
  resetCloudAgents();
  sessions.selectSession(null);
});

describe("a member's new session only uses a workspace they manage (PRO-73)", () => {
  const mine = { you: { role: "manager", canApprove: true, canManageShares: true }, authority: "manage" };
  const shared = { you: { role: "driver", canApprove: false, canManageShares: false }, authority: "participate" };
  const visible = { you: { role: "none", canApprove: false, canManageShares: false }, authority: "participate" };

  it("creates a workspace of their own rather than adding a session to, or waking, someone else's", async () => {
    // Running and shared with them as a driver; another only visible; another stopped.
    await place([item("teammate", { repositories: [api], accessMode: "organization", lastActivityAt: 50, ...shared }), item("other", { repositories: [api], accessMode: "organization", lastActivityAt: 40, ...visible }), item("asleep", { repositories: [api], accessMode: "organization", state: "suspended", lastActivityAt: 30, ...shared })]);
    expect(flow.planCloudStart(project("github.com/acme/api"))).toEqual({ kind: "create" });
  });

  it("reuses their own running workspace, and wakes their own stopped one, whatever else is in the project", async () => {
    await place([item("teammate", { repositories: [api], accessMode: "organization", lastActivityAt: 90, ...shared }), item("own", { repositories: [api], lastActivityAt: 10, ...mine })]);
    expect(flow.planCloudStart(project("github.com/acme/api"))).toMatchObject({ kind: "reuse", node: { key: `cloud:${ORG}:own` } });
    await place([item("teammate", { repositories: [api], accessMode: "organization", lastActivityAt: 90, ...shared }), item("own", { repositories: [api], state: "suspended", lastActivityAt: 10, ...mine })]);
    expect(flow.planCloudStart(project("github.com/acme/api"))).toMatchObject({ kind: "wake", node: { key: `cloud:${ORG}:own` } });
  });

  it("never reuses or wakes a preparation workspace, even their own (PRO-20)", async () => {
    await place([item("prep", { repositories: [api], lastActivityAt: 90, preparation: { stopAfter: 1 }, ...mine })]);
    expect(flow.planCloudStart(project("github.com/acme/api"))).toEqual({ kind: "create" });
    await place([item("prep", { repositories: [api], state: "suspended", lastActivityAt: 90, preparation: { stopAfter: 1 }, ...mine }), item("own", { repositories: [api], lastActivityAt: 10, ...mine })]);
    expect(flow.planCloudStart(project("github.com/acme/api"))).toMatchObject({ kind: "reuse", node: { key: `cloud:${ORG}:own` } });
  });

  it("follows the attachment the server would grant where it reports no role", async () => {
    await place([item("theirs", { repositories: [api], accessMode: "organization", authority: "participate" })]);
    expect(flow.planCloudStart(project("github.com/acme/api"))).toEqual({ kind: "create" });
    await place([item("managed", { repositories: [api], authority: "manage" })]);
    expect(flow.planCloudStart(project("github.com/acme/api"))).toMatchObject({ kind: "reuse" });
  });
});

describe("new session in a cloud project", () => {
  it("uses the command arguments for the title and sends the full command", async () => {
    await place([item("commands", { repositories: [api] })]);
    const prompt = "/review check the login redirect";
    await flow.startInWorkspace(flow.planCloudStart(project("github.com/acme/api")) as never, { ...request, prompt });
    expect(runtimes.get("commands")!.created[0]).toMatchObject({ prompt, title: "Check the login redirect" });
  });

  it("sends the first prompt while preserving Issues when selection is disabled", async () => {
    await place([item("issue-workspace", { repositories: [api] })]);
    sessions.openIssues();
    const key = await flow.startInWorkspace(flow.planCloudStart(project("github.com/acme/api")) as never, request, { select: false });
    expect(key).toBe(`cloud:${ORG}:issue-workspace:issue-workspace-s1`);
    expect(sessions.getSessionStore().view).toBe("issues");
    expect(sessions.getSessionStore().selectedSessionId).toBeNull();
    expect(runtimes.get("issue-workspace")!.created[0]).toMatchObject({ prompt: request.prompt, agent: request.agent });
  });

  it.each(["/var/lib/terminalx/workspace/Acme/App", "/srv/terminalx/state/workspace/Acme/App"])("carries the selected absolute in-scope catalog checkout %s", async (targetDirectory) => {
    const repository = { identity: "github.com/acme/app", fullName: "Acme/App", cloneUrl: "https://github.com/Acme/App.git", ref: "main", targetDirectory, primary: true };
    await place([item("image-checkout", { repositories: [repository] })]);
    await flow.startInWorkspace(flow.planCloudStart(project("github.com/acme/app")) as never, request);
    expect(runtimes.get("image-checkout")!.created[0]).toMatchObject({ repository: { identity: "github.com/acme/app", directory: targetDirectory } });
  });

  it.each(["/home/repos/Acme/App", "/var/lib/terminalx/workspace-other/Acme/App"])("refuses unsupported advertised Environment scope %s before waking", async (targetDirectory) => {
    const repository = { identity: "github.com/acme/app", fullName: "Acme/App", cloneUrl: "https://github.com/Acme/App.git", ref: null, targetDirectory, primary: true };
    await place([item("image-outside", { state: "suspended", repositories: [repository] })]);
    await expect(flow.startInWorkspace(flow.planCloudStart(project("github.com/acme/app")) as never, request)).rejects.toThrow("cloud_repository_checkout_scope_unsupported");
    expect(mocks.workspaceConnection).not.toHaveBeenCalled();
  });

  it("does not accept an unselected advertised absolute checkout", async () => {
    await place([item("unselected", { repositories: [{ ...api, fullName: null, targetDirectory: "/var/lib/terminalx/workspace/api" }] })]);
    await expect(flow.startInWorkspace(flow.planCloudStart(project("github.com/acme/api")) as never, request)).rejects.toThrow("cloud_repository_checkout_unavailable");
    expect(mocks.workspaceConnection).not.toHaveBeenCalled();
  });

  it("refuses an old runtime instead of letting it ignore the selected checkout", async () => {
    await place([item("old-runtime", { repositories: [api] })]);
    const runtime = fakeRuntime("old-runtime", { ...connected, capabilities: ["session/1", "session/2"] });
    vi.spyOn(runtime.connection.client, "hasCapability").mockImplementation((capability) => capability !== "session-repository/1");
    runtimes.set("old-runtime", runtime);
    await expect(flow.startInWorkspace(flow.planCloudStart(project("github.com/acme/api")) as never, request)).rejects.toThrow("cloud_repository_session_runtime_update_required");
    expect(runtime.created).toEqual([]);
  });

  it("requires an advertised checkout directory, not catalog identity alone", async () => {
    await place([item("unplanned", { repositories: [{ ...api, targetDirectory: null }] })]);
    await expect(flow.startInWorkspace(flow.planCloudStart(project("github.com/acme/api")) as never, request)).rejects.toThrow("cloud_repository_checkout_unavailable");
    expect(mocks.workspaceConnection).not.toHaveBeenCalled();
  });

  it("never retries a repository checkout refusal as a blank non-worktree session", async () => {
    await place([item("wrong-origin", { repositories: [api] })]);
    const runtime = fakeRuntime("wrong-origin", connected);
    runtime.connection.client.createAgentTab.mockRejectedValue(new Error("repository checkout is not a git repository"));
    runtimes.set("wrong-origin", runtime);
    await expect(flow.startInWorkspace(flow.planCloudStart(project("github.com/acme/api")) as never, request)).rejects.toThrow("repository checkout");
    expect(runtime.connection.client.createAgentTab).toHaveBeenCalledTimes(1);
  });

  it("reuses the most recently active running workspace, with a worktree, and selects the new session", async () => {
    await place([item("old", { repositories: [api], lastActivityAt: 5 }), item("recent", { repositories: [api], lastActivityAt: 50 })]);
    const plan = flow.planCloudStart(project("github.com/acme/api"));
    expect(plan).toMatchObject({ kind: "reuse", node: { key: `cloud:${ORG}:recent` } });
    const key = await flow.startInWorkspace(plan as never, request);
    expect(key).toBe(`cloud:${ORG}:recent:recent-s1`);
    expect(sessions.getSessionStore().selectedSessionId).toBe(key);
    expect(runtimes.get("recent")!.created[0]).toMatchObject({ agent: "claude", model: "opus", useWorktree: true, prompt: request.prompt, title: "Fix the login redirect", repository: { identity: "github.com/acme/api", directory: "api" } });
    expect(mocks.workspaceConnection.mock.calls).toEqual([[{ kind: "cloud", organizationId: ORG, workspaceId: "recent" }, "connect"]]);
    expect(mocks.api.cloudWorkspaceResume).not.toHaveBeenCalled();
    expect(mocks.api.cloudWorkspaceCreate).not.toHaveBeenCalled();
  });

  it("reuses a workspace whose first prompt failed once an agent has run there, as Open workspace does (PRO-23 Q3, #499)", async () => {
    // A failed launch starts no session; the machine is Ready.
    const failedLaunch = { launch: { phase: "failed", state: "failed", agent: "claude", timings: { failedAt: 0 } } };
    const quiet = { runtimeActivity: { online: true, reportedAt: 1, activeTurns: 0, pendingApprovals: 0 } };
    await place([item("alpha", { repositories: [api], lastActivityAt: 50, ...failedLaunch, ...quiet })]);
    // Nothing has run since: the failure stands, and the workspace is neither reused nor openable.
    expect(flow.planCloudStart(project("github.com/acme/api"))).toEqual({ kind: "create" });
    expect(workspaceOpenable(project("github.com/acme/api").workspaces[0].item)).toBe(false);
    // An agent ran there since (its session is known here): the failure is history, for "+" and Open workspace alike.
    catalog.cacheCloudSessions(ORG, "alpha", [{ id: "s1", projectPath: "/w", cwd: "/w", title: "Echo", created: "2026-10-17T10:00:00.000Z", modified: "2026-10-17T10:00:00.000Z", archived: false, pinned: false, tabs: [{ id: "t1", harness: "claude", title: null, model: "opus", permissionMode: "default", status: "idle", created: "2026-10-17T10:00:00.000Z", modified: "2026-10-17T10:00:00.000Z" }] }] as never, ["session/1"]);
    expect(flow.planCloudStart(project("github.com/acme/api"))).toMatchObject({ kind: "reuse", node: { key: `cloud:${ORG}:alpha` } });
    expect(workspaceOpenable(project("github.com/acme/api").workspaces[0].item)).toBe(true);
    // Or its runtime reports a turn now, with nothing known here.
    catalog.resetCloudCatalog();
    await place([item("alpha", { repositories: [api], lastActivityAt: 50, ...failedLaunch, runtimeActivity: { online: true, reportedAt: 1, activeTurns: 1, pendingApprovals: 0 } })]);
    expect(flow.planCloudStart(project("github.com/acme/api"))).toMatchObject({ kind: "reuse" });
    // A workspace that needs attention is never a home for a new session.
    await place([item("alpha", { repositories: [api], state: "attention-required", lastActivityAt: 50 })]);
    expect(flow.planCloudStart(project("github.com/acme/api"))).toEqual({ kind: "create" });
  });

  it("reuses a recovered workspace while the server still says attention-required", async () => {
    const failed = item("alpha", { repositories: [api], state: "attention-required",
      launch: { phase: "failed", state: "failed", category: "agent-sign-in-required", timings: { failedAt: 10 } },
    });
    await place([failed]);
    expect(flow.planCloudStart(project("github.com/acme/api"))).toEqual({ kind: "create" });
    await place([{ ...failed, workspace: { ...failed.workspace,
      runtimeActivity: { online: true, reporting: true, stale: false, activeTurns: 1, pendingApprovals: 0, reportedAt: 20 },
    } }]);
    await place([{ ...failed, workspace: { ...failed.workspace,
      runtimeActivity: { online: true, reporting: true, stale: false, activeTurns: 0, pendingApprovals: 0, reportedAt: 30 },
    } }]);
    const plan = flow.planCloudStart(project("github.com/acme/api"));
    expect(plan).toMatchObject({ kind: "reuse", node: { item: { workspace: { state: "attention-required" } } } });
    const key = await flow.startInWorkspace(plan as never, request);
    expect(key).toBe(`cloud:${ORG}:alpha:alpha-s1`);
    expect(runtimes.get("alpha")!.created).toHaveLength(1);
    expect(mocks.api.cloudWorkspaceCreate).not.toHaveBeenCalled();
    expect(mocks.api.cloudWorkspaceResume).not.toHaveBeenCalled();

    // Recovery of the launch does not authorize reuse through a separate provider failure.
    await place([{ ...failed, latestOperation: { id: "new-failure", action: "resume", state: "failed", errorCode: "cloud_provider_unavailable" } } as CloudWorkspaceListItem]);
    expect(flow.planCloudStart(project("github.com/acme/api"))).toEqual({ kind: "create" });
  });

  it("follows the local worktree preference when it is off", async () => {
    await place([item("recent", { repositories: [api] })]);
    await flow.startInWorkspace(flow.planCloudStart(project("github.com/acme/api")) as never, { ...request, useWorktree: false });
    expect(runtimes.get("recent")!.created[0].useWorktree).toBe(false);
  });

  it("makes exactly one wake for new sessions on a stopped workspace, however many start at once", async () => {
    await place([item("sleepy", { state: "suspended", repositories: [api] })]);
    const plan = flow.planCloudStart(project("github.com/acme/api"));
    expect(plan.kind).toBe("wake");
    const keys = await Promise.all([flow.startInWorkspace(plan as never, request), flow.startInWorkspace(plan as never, { ...request, prompt: "Second" })]);
    expect([...keys].sort()).toEqual([`cloud:${ORG}:sleepy:sleepy-s1`, `cloud:${ORG}:sleepy:sleepy-s2`]);
    const wakes = mocks.workspaceConnection.mock.calls.filter((call) => call[1] === "wake").length + runtimes.get("sleepy")!.connection.activate.mock.calls.length;
    expect(wakes).toBe(1);
    // The native attach resumes it; nothing here calls resume on its own.
    expect(mocks.api.cloudWorkspaceResume).not.toHaveBeenCalled();
  });

  describe("the list says running, the runtime has stopped by itself", () => {
    // What the native side does on attach: parked as suspended on `connect`, resumed on `wake`.
    const idleStopped = () =>
      mocks.workspaceConnection.mockImplementation(async (target: { workspaceId: string }, activation: string) => {
        let runtime = runtimes.get(target.workspaceId);
        if (!runtime) runtimes.set(target.workspaceId, (runtime = fakeRuntime(target.workspaceId, { state: "suspended" })));
        if (activation === "wake") queueMicrotask(() => runtime!.set(connected));
        return runtime.connection;
      });
    const wakes = (id: string) => mocks.workspaceConnection.mock.calls.filter((call) => call[1] === "wake").length + (runtimes.get(id)?.connection.activate.mock.calls.length ?? 0);

    it("the app's form wakes it: starting a session there is the person's own action", async () => {
      await place([item("dozed", { repositories: [api] })]);
      idleStopped();
      const plan = flow.planCloudStart(project("github.com/acme/api"));
      expect(plan.kind).toBe("reuse");
      expect(await flow.startInWorkspace(plan as never, request)).toBe(`cloud:${ORG}:dozed:dozed-s1`);
      expect(wakes("dozed")).toBe(1);
    });

    it("a caller that was not told to wake gets cloud_workspace_stopped, and nothing is woken or created (PRO-40)", async () => {
      await place([item("dozed", { repositories: [api] })]);
      idleStopped();
      const plan = flow.planCloudStart(project("github.com/acme/api"));
      await expect(flow.startInWorkspace(plan as never, request, { select: false, wakeIfStopped: false })).rejects.toThrow("cloud_workspace_stopped");
      const asked = vi.fn(async () => false);
      await expect(flow.startInWorkspace(plan as never, request, { select: false, wakeIfStopped: asked })).rejects.toThrow("cloud_workspace_stopped");
      expect(asked).toHaveBeenCalledTimes(1);
      expect(wakes("dozed")).toBe(0);
      expect(runtimes.get("dozed")!.created).toEqual([]);
      expect(mocks.api.cloudWorkspaceResume).not.toHaveBeenCalled();
      // Told to: one wake, and the session is not selected in the window.
      expect(await flow.startInWorkspace(plan as never, request, { select: false, wakeIfStopped: async () => true })).toBe(`cloud:${ORG}:dozed:dozed-s1`);
      expect(wakes("dozed")).toBe(1);
      expect(sessions.getSessionStore().selectedSessionId).toBeNull();
    });
  });

  it("puts two sessions in one project on the same workspace and connection", async () => {
    await place([item("recent", { repositories: [api] })]);
    const node = project("github.com/acme/api");
    await flow.startInWorkspace(flow.planCloudStart(node) as never, request);
    await flow.startInWorkspace(flow.planCloudStart(node) as never, { ...request, prompt: "Add tests" });
    expect(mocks.workspaceConnection).toHaveBeenCalledTimes(1);
    expect(runtimes.get("recent")!.created.map((params) => params.title)).toEqual(["Fix the login redirect", "Add tests"]);
    // Both are listed under the project once the runtime's list is read.
    await vi.waitFor(() => {
      const rows = cloudSessions.buildCloudSessions({ item: catalog.findCloudWorkspace(catalog.getCloudCatalog(), ORG, "recent")!, cached: catalog.getCloudCatalog().orgs[ORG].sessions.recent });
      expect(rows.map((row) => row.title).sort()).toEqual(["Add tests", "Fix the login redirect"]);
    });
  });

  it("a create needs the cost confirmation: nothing is created until it is confirmed, and the quota is shown", async () => {
    await place([], { used: 1, limit: 2 });
    const target = catalog.placeCloudProjects(catalog.getCloudCatalog().orgs[ORG], {}, { added: [] }).projects[0] ?? {
      key: `cloud:${ORG}:github.com/acme/web`,
      orgId: ORG,
      identity: "github.com/acme/web",
      fullName: "acme/web",
      selected: true,
      pinned: false,
      blank: false,
      workspaces: [],
    };
    expect(flow.planCloudStart(target)).toEqual({ kind: "create" });
    const prepared = await flow.prepareCloudCreate(target, request);
    expect(prepared.quota).toEqual({ used: 1, limit: 2 });
    expect(prepared.quote.activeHourlyMicros).toBe(120_000);
    expect(mocks.api.cloudWorkspaceCreate).not.toHaveBeenCalled();

    const created = item("fresh", { state: "provisioning", repositories: [{ ...api, identity: "github.com/acme/web", fullName: "acme/web" }], launch: { launchId: "l", phase: "allocating", state: "pending", workBranch: "terminalx/x", agent: "claude", sessionId: null, tabId: null, timings: {} } });
    mocks.api.cloudWorkspaceCreate.mockResolvedValue({ workspace: created.workspace, operation: { id: "op", state: "running", type: "create", stage: "queued" } });
    sessions.startCloudSessionIn(target.key);
    await flow.confirmCloudCreate(prepared);
    expect(mocks.api.cloudWorkspaceCreate).toHaveBeenCalledTimes(1);
    const sent = mocks.api.cloudWorkspaceCreate.mock.calls[0][0];
    expect(sent).toMatchObject({ confirmProviderSpend: true, quoteId: "quote-1", repositories: [{ cloneUrl: "https://github.com/acme/web.git", ref: null }], launch: { agent: "claude", prompt: request.prompt } });
    expect(sent.idempotencyKey).toBe(prepared.pending.idempotencyKey);
    // The first session is selected once the runtime names it.
    await place([{ ...created, workspace: { ...created.workspace, state: "ready", launch: { ...created.workspace.launch!, phase: "running", state: "started", sessionId: "first", tabId: "t" } } }]);
    expect(sessions.getSessionStore().selectedSessionId).toBe(`cloud:${ORG}:fresh:first`);
  });

  it("at the limit, sends no quote and no create", async () => {
    await place([], { used: 2, limit: 2 });
    const target = { key: `cloud:${ORG}:github.com/acme/web`, orgId: ORG, identity: "github.com/acme/web", fullName: "acme/web", selected: true, pinned: false, blank: false, workspaces: [] } as never;
    await expect(flow.prepareCloudCreate(target, request)).rejects.toMatchObject({ code: "cloud_workspace_quota_exceeded" });
    expect(mocks.api.cloudWorkspaceQuote).not.toHaveBeenCalled();
    expect(mocks.api.cloudWorkspaceCreate).not.toHaveBeenCalled();
  });

  it("with no limit, is never refused before the server is asked, however many are in use (PRO-371)", async () => {
    const target = { key: `cloud:${ORG}:github.com/acme/web`, orgId: ORG, identity: "github.com/acme/web", fullName: "acme/web", selected: true, pinned: false, blank: false, workspaces: [] } as never;
    // The server leaves `limit` out; a null means the same. Compared as numbers, 60 >= null would refuse every create.
    for (const quota of [{ used: 60, running: { used: 60 }, total: { used: 75 } }, { used: 60, limit: null, running: { used: 60, limit: null } }]) {
      await place([], quota);
      const prepared = await flow.prepareCloudCreate(target, request);
      expect(prepared.quota).toEqual(quota);
      expect(prepared.quote.activeHourlyMicros).toBe(120_000);
    }
    expect(mocks.api.cloudWorkspaceQuote).toHaveBeenCalledTimes(2);
    expect(mocks.api.cloudWorkspaceCreate).not.toHaveBeenCalled();
  });

  // PRO-372: the organization's provider was connected in the web console, with new machines paused.
  it("says new machines are paused, not that a provider is needed, when the only provider is connected but paused", async () => {
    await place([], { used: 0, limit: 2 });
    mocks.api.cloudProviders.mockResolvedValue({
      providers: [{ id: "box", displayName: "Boat", availability: "disabled-for-create", canManage: true, connection: { state: "connected", connectedAt: 1, lastValidatedAt: 1, credentialFingerprint: "fp" } }],
    });
    const target = { key: `cloud:${ORG}:github.com/acme/web`, orgId: ORG, identity: "github.com/acme/web", fullName: "acme/web", selected: true, pinned: false, blank: false, workspaces: [] } as never;
    await expect(flow.prepareCloudCreate(target, request)).rejects.toMatchObject({ code: "cloud_provider_creation_paused", detail: "Boat" });
    expect(mocks.api.cloudWorkspaceQuote).not.toHaveBeenCalled();
    expect(mocks.api.cloudWorkspaceCreate).not.toHaveBeenCalled();
  });

  it("asks a new workspace for a native Codex first tab only for Codex, and only when Settings → Experimental says so (#745)", async () => {
    await place([], { used: 0, limit: 5 });
    const target = { key: `cloud:${ORG}:github.com/acme/web`, orgId: ORG, identity: "github.com/acme/web", fullName: "acme/web", selected: true, pinned: false, blank: false, workspaces: [] } as never;
    let on = false;
    mocks.invoke.mockImplementation(async (command: string) => (command === "experimental_settings" ? { nativeCodex: on } : undefined));
    const launch = async (agent: string) => (await flow.prepareCloudCreate(target, { ...request, agent, model: "" })).pending.request.launch;
    expect(await launch("codex")).not.toHaveProperty("nativeCodex");
    on = true;
    expect(await launch("codex")).toMatchObject({ agent: "codex", prompt: request.prompt, nativeCodex: true });
    expect(await launch("claude")).not.toHaveProperty("nativeCodex");
  });

  it("adds the new-chat prompts to the launch once, and keeps the person's words in the form a retry compares (PRO-154)", async () => {
    await place([], { used: 0, limit: 5 });
    const { setPrefs } = await import("@/lib/prefs");
    setPrefs({ actionPrompts: { general: "Prefer small commits." } });
    try {
      const target = { key: `cloud:${ORG}:github.com/acme/web`, orgId: ORG, identity: "github.com/acme/web", fullName: "acme/web", selected: true, pinned: false, blank: false, workspaces: [] } as never;
      const prepared = await flow.prepareCloudCreate(target, request);
      expect(prepared.form.prompt).toBe(request.prompt);
      expect(prepared.pending.request.launch!.prompt).toBe(`${request.prompt}\n\nAdditional instructions:\nPrefer small commits.`);
    } finally {
      setPrefs({ actionPrompts: {} });
    }
  });
});

describe("blank projects", () => {
  it("the first session creates one workspace with no repository, named after the project; a second session reuses it", async () => {
    await place([], { used: 0, limit: 2 });
    const pending = project("blank/scratch", ["scratch"]);
    expect(pending).toMatchObject({ blank: true, fullName: "scratch", workspaces: [] });
    expect(flow.planCloudStart(pending)).toEqual({ kind: "create" });
    const prepared = await flow.prepareCloudCreate(pending, request);
    // No repository to check: only that the prompt's agent has a login (PRO-78).
    expect(mocks.api.cloudWorkspacePreflight).toHaveBeenCalledTimes(1);
    const [checked, , agent] = mocks.api.cloudWorkspacePreflight.mock.calls[0]!;
    expect([checked, agent]).toEqual([[], "claude"]);
    const created = item("scratch-ws", { name: "scratch", repositories: [], state: "ready" });
    mocks.api.cloudWorkspaceCreate.mockResolvedValue({ workspace: created.workspace, operation: { id: "op", state: "succeeded", type: "create", stage: "ready" } });
    await flow.confirmCloudCreate(prepared);
    expect(mocks.api.cloudWorkspaceCreate).toHaveBeenCalledTimes(1);
    expect(mocks.api.cloudWorkspaceCreate.mock.calls[0][0]).toMatchObject({ name: "scratch", repositories: [] });

    // The server lists it: the same project, now with its workspace; the next `+` reuses it.
    await place([created]);
    const again = project("blank/scratch", ["scratch"]);
    expect(again.workspaces.map((node) => node.item.workspace.id)).toEqual(["scratch-ws"]);
    const plan = flow.planCloudStart(again);
    expect(plan.kind).toBe("reuse");
    await flow.startInWorkspace(plan as never, { ...request, prompt: "Second task" });
    expect(mocks.api.cloudWorkspaceCreate).toHaveBeenCalledTimes(1);
    expect(runtimes.get("scratch-ws")!.created).toHaveLength(1);
    expect(runtimes.get("scratch-ws")!.created[0]).not.toHaveProperty("repository");
  });

  it("asks the workspace for native Codex only for a Codex tab, and only when Settings → Experimental says so (#644)", async () => {
    await place([item("native-ws", { name: "notes", repositories: [] })]);
    const node = project("blank/notes");
    const sent = () => runtimes.get("native-ws")!.connection.client.createAgentTab.mock.calls.map((call) => (call[0] as { nativeCodex?: boolean }).nativeCodex);
    let on = false;
    mocks.invoke.mockImplementation(async (command: string) => (command === "experimental_settings" ? { nativeCodex: on } : undefined));
    await flow.startInWorkspace(flow.planCloudStart(node) as never, { ...request, agent: "codex", model: "" });
    on = true;
    await flow.startInWorkspace(flow.planCloudStart(node) as never, { ...request, agent: "codex", model: "" });
    await flow.startInWorkspace(flow.planCloudStart(node) as never, request);
    expect(sent()).toEqual([undefined, true, undefined]);
  });

  it("falls back to working in the folder when the runtime cannot cut a worktree there", async () => {
    await place([item("old-blank", { name: "notes", repositories: [] })]);
    const node = project("blank/notes");
    const runtime = () => runtimes.get("old-blank")!;
    const plan = flow.planCloudStart(node);
    const started = flow.startInWorkspace(plan as never, request);
    await vi.waitFor(() => expect(runtimes.has("old-blank")).toBe(true));
    runtime().connection.client.createAgentTab.mockRejectedValueOnce(new Error("not a git repository"));
    await started;
    const calls = runtime().connection.client.createAgentTab.mock.calls.map((call) => (call[0] as { useWorktree: boolean }).useWorktree);
    expect(calls.at(-1)).toBe(false);
  });
});

describe("every organization live (CS-18)", () => {
  const ORG_B = "org-b";
  const target = { key: `cloud:${ORG_B}:github.com/beta/web`, orgId: ORG_B, identity: "github.com/beta/web", fullName: "beta/web", selected: true, pinned: false, blank: false, workspaces: [] } as never;

  beforeEach(async () => {
    mocks.status = {
      ...mocks.status,
      multiOrg: true,
      organizations: [
        { id: ORG, name: "Acme", role: "admin", isPersonal: false, cloud: { enabled: true, flags: {} } },
        { id: ORG_B, name: "Beta", role: "member", isPersonal: false, cloud: { enabled: true, flags: { "cloud.workspaces.provider.machine0.v1": false, "cloud.workspaces.provider.box.v1": true } } },
      ],
    };
    await catalog.ingestCloudList({ workspaces: [], quota: { used: 0, limit: 2 } }, ORG_B);
    // Provider names come from the descriptors the server publishes (PRO-415).
    learnDescriptors();
  });

  it("creates in another organization without switching: every call names it, and its provider comes from its flags", async () => {
    const prepared = await flow.prepareCloudCreate(target, request);
    // That organization's provider list is answered only while it is the default one.
    expect(mocks.api.cloudProviders).not.toHaveBeenCalled();
    expect(mocks.api.cloudWorkspaceSetup).toHaveBeenCalledTimes(1);
    expect(mocks.api.cloudWorkspaceSetup).toHaveBeenCalledWith("box", ORG_B);
    expect(mocks.api.cloudWorkspacePreflight).toHaveBeenCalledWith(expect.any(Array), ORG_B, "claude");
    expect(mocks.api.cloudWorkspaceQuote).toHaveBeenCalledWith(expect.objectContaining({ provider: "box" }), ORG_B);
    expect(mocks.api.cloudWorkspaceCreate).not.toHaveBeenCalled();

    const created = { ...item("fresh-b", { state: "provisioning" }), workspace: { ...item("fresh-b", { state: "provisioning" }).workspace, orgId: ORG_B } };
    mocks.api.cloudWorkspaceCreate.mockResolvedValue({ workspace: created.workspace, operation: { id: "op", state: "running", type: "create", stage: "queued" } });
    await flow.confirmCloudCreate(prepared);
    expect(mocks.api.cloudWorkspaceCreate).toHaveBeenCalledWith(expect.objectContaining({ confirmProviderSpend: true }), ORG_B);
  });

  it("says a provider is needed when none offered by the organization is connected in it", async () => {
    mocks.api.cloudWorkspaceSetup.mockRejectedValue({ code: "cloud_provider_connection_required" });
    await expect(flow.prepareCloudCreate(target, request)).rejects.toMatchObject({ code: "cloud_provider_connection_required" });
    expect(mocks.api.cloudWorkspaceCreate).not.toHaveBeenCalled();
  });

  it("moves past a provider only when it is not connected there, and names it for people", async () => {
    mocks.status = {
      ...mocks.status,
      organizations: mocks.status.organizations!.map((org) =>
        org.id === ORG_B ? { ...org, cloud: { enabled: true, flags: { "cloud.workspaces.provider.box.v1": true, "cloud.workspaces.provider.machine0.v1": true } } } : org,
      ),
    };
    mocks.api.cloudWorkspaceSetup.mockImplementation(async (provider: string) => {
      if (provider === "box") throw { code: "cloud_provider_connection_required" };
      return { defaults: { sourceId: "s", locationId: "l", machineClassId: "m", idleSuspendMinutes: 30, retentionDays: 7, networkPolicy: "open" } };
    });
    const prepared = await flow.prepareCloudCreate(target, request);
    expect(mocks.api.cloudWorkspaceSetup.mock.calls.map(([provider]) => provider)).toEqual(["box", "machine0"]);
    expect(prepared.form.provider).toBe("machine0");
    expect(prepared.providerLabel).toBe("Machine0");
  });

  // PRO-372: an organization made in the web console, not the active one, whose Boat connection has new machines paused.
  it("says new machines are paused there, not that the provider is unavailable, when the server refuses its setup for that", async () => {
    mocks.status = {
      ...mocks.status,
      organizations: mocks.status.organizations!.map((org) =>
        org.id === ORG_B ? { ...org, cloud: { enabled: true, flags: { "cloud.workspaces.provider.box.v1": true, "cloud.workspaces.provider.hetzner.v1": true } } } : org,
      ),
    };
    mocks.api.cloudWorkspaceSetup.mockImplementation(async (provider: string) => {
      throw { code: provider === "box" ? "cloud_provider_creation_disabled" : "cloud_provider_connection_required" };
    });
    await expect(flow.prepareCloudCreate(target, request)).rejects.toMatchObject({ code: "cloud_provider_creation_paused", detail: "Boat" });
    expect(mocks.api.cloudWorkspaceSetup.mock.calls.map(([provider]) => provider)).toEqual(["box", "hetzner"]);
    expect(mocks.api.cloudWorkspaceCreate).not.toHaveBeenCalled();
  });

  // PRO-415: the organization's provider flags are the server's answer, and
  // the descriptors order them. The flags reach the webview sorted by key
  // (the account status keeps them in a sorted map), so a provider whose id
  // sorts first is not thereby first: a described one with a later order,
  // and one the app has no descriptor for, come after Boat.
  it("tries the providers the organization's flags turn on in the descriptors' order, not the flags' key order", async () => {
    const acme = { ...DESCRIPTORS["local-docker"]!, id: "acme-cloud", label: "Acme Cloud", order: 90, billedByProvider: true };
    rememberCloudProviders([...Object.values(DESCRIPTORS), acme].map((descriptor) => ({ id: descriptor.id, descriptor }) as CloudProviderSummary));
    const flags = (ids: string[]) => Object.fromEntries(ids.map((id) => [`cloud.workspaces.provider.${id}.v1`, true]));
    mocks.status = {
      ...mocks.status,
      organizations: mocks.status.organizations!.map((org) =>
        org.id === ORG_B ? { ...org, cloud: { enabled: true, flags: { ...flags(["aaa-unknown", "acme-cloud", "box"]), "cloud.workspaces.provider.machine0.v1": false } } } : org,
      ),
    };
    const prepared = await flow.prepareCloudCreate(target, request);
    expect(mocks.api.cloudWorkspaceSetup.mock.calls.map(([provider]) => provider)).toEqual(["box"]);
    expect(prepared.form.provider).toBe("box");

    mocks.api.cloudWorkspaceSetup.mockClear();
    mocks.api.cloudWorkspaceSetup.mockImplementation(async (provider: string) => {
      if (provider !== "aaa-unknown") throw { code: "cloud_provider_connection_required" };
      return { defaults: { sourceId: "s", locationId: "l", machineClassId: "m", idleSuspendMinutes: 30, retentionDays: 7, networkPolicy: "open" } };
    });
    const last = await flow.prepareCloudCreate(target, request);
    expect(mocks.api.cloudWorkspaceSetup.mock.calls.map(([provider]) => provider)).toEqual(["box", "acme-cloud", "aaa-unknown"]);
    expect(last.form.provider).toBe("aaa-unknown");
    expect(last.providerLabel).toBe("aaa-unknown");
  });

  it("creates on Hetzner in an organization that offers only Hetzner (PRO-10)", async () => {
    mocks.status = {
      ...mocks.status,
      organizations: mocks.status.organizations!.map((org) =>
        org.id === ORG_B ? { ...org, cloud: { enabled: true, flags: { "cloud.workspaces.provider.machine0.v1": false, "cloud.workspaces.provider.box.v1": false, "cloud.workspaces.provider.hetzner.v1": true } } } : org,
      ),
    };
    const prepared = await flow.prepareCloudCreate(target, request);
    expect(mocks.api.cloudWorkspaceSetup.mock.calls.map(([provider]) => provider)).toEqual(["hetzner"]);
    expect(mocks.api.cloudWorkspaceQuote).toHaveBeenCalledWith(expect.objectContaining({ provider: "hetzner" }), ORG_B);
    expect(prepared.form.provider).toBe("hetzner");
    expect(prepared.providerLabel).toBe("Hetzner Cloud");
  });

  it.each(["organization_admin_required", "cloud_workspace_network_unavailable", "cloud_workspace_rate_limited"])("shows the real setup error (%s) instead of trying the next provider", async (code) => {
    mocks.api.cloudWorkspaceSetup.mockRejectedValue({ code, retryable: true });
    await expect(flow.prepareCloudCreate(target, request)).rejects.toMatchObject({ code });
    expect(mocks.api.cloudWorkspaceSetup).toHaveBeenCalledTimes(1);
    expect(mocks.api.cloudWorkspaceQuote).not.toHaveBeenCalled();
  });

  it("the default organization still reads its provider list, and names itself", async () => {
    await place([], { used: 0, limit: 2 });
    const own = { ...(target as object), key: `cloud:${ORG}:github.com/acme/web`, orgId: ORG, identity: "github.com/acme/web", fullName: "acme/web" } as never;
    await flow.prepareCloudCreate(own, request);
    expect(mocks.api.cloudProviders).toHaveBeenCalledTimes(1);
    expect(mocks.api.cloudWorkspaceSetup).toHaveBeenCalledWith("box", ORG);
  });
});

it("sends an explicit conflict opt-out for an issue whose project default is on", async () => {
  const { DEFAULT_PIPELINE_SETTINGS } = await import("./issuePipeline");
  await place([item("issue-work", { repositories: [api] })]);
  const plan = flow.planCloudStart(project("github.com/acme/api"));
  const runtime = fakeRuntime("issue-work", { ...connected, capabilities: ["session/1", "session/2", "session-repository/1", "pipeline/1"] });
  runtimes.set("issue-work", runtime);
  await flow.startInWorkspace(plan as never, {
    ...request,
    pipeline: { autoMerge: false, resolveConflicts: false },
    issue: {
      ref: { provider: "github", id: "567", identifier: "#567", title: "Session automation", url: "https://github.com/acme/api/issues/567" },
      body: "Implement automation", worktreeName: "issue-567", pipeline: true,
      settings: { ...DEFAULT_PIPELINE_SETTINGS, resolveConflicts: true },
    },
  });
  expect(runtime.created[0]).toMatchObject({
    pipeline: true,
    pipelineSettings: { resolveConflicts: true },
    pipelineOptions: { autoMerge: false, resolveConflicts: false },
  });
});

it("starts Auto PR on a cloud VM even when resolveConflicts is off, and forwards baseRef when supported", async () => {
  const { DEFAULT_PIPELINE_SETTINGS } = await import("./issuePipeline");
  await place([item("pr-base", { repositories: [api] })]);
  const plan = flow.planCloudStart(project("github.com/acme/api"));
  const runtime = fakeRuntime("pr-base", {
    ...connected,
    capabilities: ["session/1", "session/2", "session-repository/1", "session-base/1", "pipeline/1"],
  });
  runtimes.set("pr-base", runtime);
  await flow.startInWorkspace(plan as never, {
    ...request,
    baseRef: "release/2",
    pipeline: { autoMerge: false, resolveConflicts: false, on: true },
    pipelineSettings: DEFAULT_PIPELINE_SETTINGS,
  });
  expect(runtime.created[0]).toMatchObject({
    baseRef: "release/2",
    pipeline: true,
    pipelineOptions: { autoMerge: false, resolveConflicts: false },
  });
});

it("uploads pre-start attachments atomically on composer/6 cloud VMs and refuses older runtimes with Auto PR", async () => {
  await place([item("attach-vm", { repositories: [api] })]);
  const plan = flow.planCloudStart(project("github.com/acme/api"));
  const attachPart = vi.fn(async (params: { attachmentId: string; last: boolean }) => ({
    attachmentId: params.attachmentId,
    size: 3,
    complete: params.last,
  }));
  const runtime = fakeRuntime("attach-vm", {
    ...connected,
    capabilities: ["session/1", "session/2", "session-repository/1", "pipeline/1", "composer/3", "composer/4", "composer/6"],
  });
  (runtime.connection.client as Record<string, unknown>).attachPart = attachPart;
  runtimes.set("attach-vm", runtime);
  const image = { mediaType: "image/png", data: "YWJj", name: "shot.png" };
  const file = { name: "plan.md", data: "IyBQbGFuCg==", mediaType: "text/markdown" };

  await flow.startInWorkspace(plan as never, {
    ...request,
    prompt: "",
    images: [image],
    files: [file],
    pipeline: { autoMerge: false, resolveConflicts: false, on: true },
  });
  expect(attachPart).toHaveBeenCalledTimes(2);
  expect(attachPart.mock.calls[0][0]).not.toHaveProperty("sessionId");
  expect(runtime.created[0]).toMatchObject({
    pipeline: true,
    images: [expect.any(String)],
    files: [expect.any(String)],
  });

  // Older VM without composer/6 refuses pre-start attachments when Auto PR is active.
  await place([item("old-attach-vm", { repositories: [api] })]);
  const oldPlan = flow.planCloudStart(project("github.com/acme/api"));
  const oldRuntime = fakeRuntime("old-attach-vm", {
    ...connected,
    capabilities: ["session/1", "session/2", "session-repository/1", "pipeline/1", "composer/3", "composer/4"],
  });
  runtimes.set("old-attach-vm", oldRuntime);
  await expect(
    flow.startInWorkspace(oldPlan as never, {
      ...request,
      images: [image],
      pipeline: { autoMerge: false, resolveConflicts: false, on: true },
    }),
  ).rejects.toThrow("Update it, or send attachments after the session starts");
});

describe("session placement with explicit organization readiness", () => {
  const target = {
    key: `cloud:${ORG}:github.com/acme/api` as const,
    orgId: ORG, identity: "github.com/acme/api", fullName: "acme/api",
    selected: true, pinned: false, blank: false, workspaces: [],
  };
  const credential = { kind: "agent-credential", agent: "claude", status: "verified" };

  it("requires the organization-specific placement key", () => {
    expect(flow.sessionPlacementReady(mocks.status, ORG)).toBe(false);
    mocks.status = { ...mocks.status, phase2Readiness: { other: ["cloud.workspaces.session-placement.v1"] } };
    expect(flow.sessionPlacementReady(mocks.status, ORG)).toBe(false);
    expect(flow.sessionPlacementReady(mocks.status, "other")).toBe(true);
    expect(flow.sessionPlacementReady({ ...mocks.status, state: "signed-out" }, "other")).toBe(false);
  });

  it("omits hidden providers and only reads setups for offered providers that can create", async () => {
    mocks.api.cloudProviders.mockResolvedValue({ providers: [
      { id: "visible", displayName: "Visible", availability: "available" },
      { id: "hidden", availability: "available", descriptor: { listed: false } },
      { id: "paused", displayName: "Paused", availability: "disabled-for-create" },
    ] });
    expect(await flow.cloudPlacementOffers(ORG)).toMatchObject([
      { id: "visible", error: null },
      { id: "paused", setup: null, error: { code: "cloud_provider_creation_paused" } },
    ]);
    expect(mocks.api.cloudWorkspaceSetup.mock.calls).toEqual([["visible", null]]);
    expect(mocks.api.cloudWorkspaceCreate).not.toHaveBeenCalled();
  });

  it.each([
    [[{ ...credential, agent: null }], "Could not verify the agent login"],
    [[{ ...credential, agent: "codex" }], "Could not verify the agent login"],
    [[credential, { kind: "repository", status: "failed", errorCode: "cloud_environment_version_missing" }], "cloud_environment_version_missing"],
  ])("needs explicit preflight evidence (%j)", async (checks, reason) => {
    mocks.api.cloudWorkspacePreflight.mockResolvedValue({ ready: true, checks });
    await expect(flow.checkCloudPlacement(target, request.agent)).rejects.toThrow(reason);
    expect(mocks.api.cloudWorkspaceCreate).not.toHaveBeenCalled();
  });

  it.each([
    [{ used: 1, limit: 3, running: { used: 1, limit: 3 }, total: { used: 5, limit: 5 } }, "cloud_workspace_quota_exceeded"],
    [{ used: 3, limit: 3, running: { used: 3, limit: 3 }, total: { used: 3, limit: 5 } }, "cloud_workspace_concurrency_exceeded"],
  ])("refuses a ready placement at quota %j before asking for preflight", async (quota, code) => {
    mocks.status = { ...mocks.status, phase2Readiness: { [ORG]: ["cloud.workspaces.session-placement.v1"] } };
    await place([], quota);
    const quote = await mocks.api.cloudWorkspaceQuote();
    await expect(flow.prepareCloudCreate(target, request, { quote, defaultIdleSuspendMinutes: 30, accessMode: "private" })).rejects.toMatchObject({ code });
    expect(mocks.api.cloudWorkspacePreflight).not.toHaveBeenCalled();
    expect(mocks.api.cloudWorkspaceCreate).not.toHaveBeenCalled();
  });

  it.each([true, false])("submits the displayed quote with an explicit idle choice (%s)", async (hasIdleChoice) => {
    mocks.status = { ...mocks.status, phase2Readiness: { [ORG]: ["cloud.workspaces.session-placement.v1"] } };
    mocks.api.cloudWorkspacePreflight.mockResolvedValue({ ready: true, checks: [credential] });
    const setup = { provider: "explicit", ...await mocks.api.cloudWorkspaceSetup(), allowedIdleSuspendMinutes: hasIdleChoice ? [30] : [] };
    const legacyQuote = await mocks.api.cloudWorkspaceQuote();
    mocks.api.cloudWorkspaceSetup.mockClear();
    mocks.api.cloudWorkspaceQuote.mockResolvedValue({ ...legacyQuote, id: "displayed", provider: "explicit", expiresAt: Date.now() + 60_000 });
    const quote = await flow.quoteCloudPlacement(ORG, setup, hasIdleChoice ? 30 : null);
    expect(mocks.api.cloudWorkspaceQuote).toHaveBeenLastCalledWith(expect.objectContaining({ idleSuspendMinutes: 30 }), null);
    const placement = { quote, defaultIdleSuspendMinutes: setup.defaults.idleSuspendMinutes, accessMode: "organization" } as const;
    await expect(flow.prepareCloudCreate(target, { ...request, idleSuspendMinutes: 60 }, placement))
      .rejects.toMatchObject({ code: "cloud_workspace_quote_expired" });
    const prepared = await flow.prepareCloudCreate(target, hasIdleChoice ? { ...request, idleSuspendMinutes: 30 } : request, placement);
    expect(mocks.api.cloudWorkspacePreflight).toHaveBeenCalledWith([{ cloneUrl: "https://github.com/acme/api.git", ref: null }], null, "claude");
    expect(prepared.form.provider).toBe("explicit");
    expect(prepared.pending.request).toMatchObject({ quoteId: "displayed", accessMode: "organization", confirmProviderSpend: true });
    expect(mocks.api.cloudProviders).not.toHaveBeenCalled();
    expect(mocks.api.cloudWorkspaceSetup).not.toHaveBeenCalled();
    expect(mocks.api.cloudWorkspaceCreate).not.toHaveBeenCalled();
    mocks.api.cloudWorkspaceCreate.mockResolvedValue({ workspace: item("fresh", { state: "provisioning" }).workspace });
    await flow.confirmCloudCreate(prepared, { follow: false });
    expect(mocks.api.cloudWorkspaceCreate).toHaveBeenCalledExactlyOnceWith(prepared.pending.request, null);
  });
});
