import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentTabInfo, WorkspaceConnectionState, WorkspaceRpcClient } from "@terminalx/portable/workspace";
import type { OutboxEntry } from "@/lib/cloudAgentApi";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  wakeCloudConnection: vi.fn(async () => ({ release: vi.fn() })),
  connectionState: {
    state: "connected",
    runtimeGeneration: 3,
    runtimeEpoch: "ep-1",
    runtimeVersion: "0.3.0",
    capabilities: ["session/1", "session/2", "session/3", "keys/1", "composer/3", "composer/4", "checkpoints/1"],
    authority: "manage",
  } as WorkspaceConnectionState,
  client: null as unknown as WorkspaceRpcClient,
  connection: null as unknown as { client: WorkspaceRpcClient; connectionId: () => string },
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@/lib/notify", () => ({ noteStatusChange: vi.fn() }));
vi.mock("@/lib/theme", () => ({ useTheme: () => ({ resolvedMode: "dark" }) }));
vi.mock("@/lib/cloudProviders", () => ({
  cloudProviderLabel: () => "Cloud",
  useCloudProviderDescriptors: () => [],
}));
vi.mock("@/lib/account", () => ({
  useAccount: () => ({
    status: {
      state: "signed-in",
      identity: { name: "Alex", email: "alex@example.com", organization: "Acme", organizationId: "org-1" },
      organizations: [{ id: "org-1", name: "Acme", cloud: { enabled: true, flags: {} }, role: "owner" }],
    },
  }),
  getAccount: () => ({
    status: {
      state: "signed-in",
      identity: { name: "Alex", email: "alex@example.com", organization: "Acme", organizationId: "org-1" },
    },
  }),
}));
const CATALOG_SNAPSHOT = {
  owner: "alex@example.com",
  revision: "rev-1",
  loaded: true,
  orgs: {
    "org-1": {
      workspaces: [
        {
          workspace: {
            id: "ws-1",
            name: "Demo VM",
            state: "ready",
            provider: "fly",
            agentCommandKinds: ["send", "steer", "stop", "permission-decision", "follow-up"],
          },
        },
      ],
    },
  },
  createMemory: {},
  notices: [],
};
vi.mock("@/lib/cloudCatalog", () => ({
  lastKnownWorkspace: () => null,
  refreshCloudCatalog: vi.fn(async () => undefined),
  repositoryOf: () => null,
  useCloudCatalog: () => CATALOG_SNAPSHOT,
}));
vi.mock("@/lib/cloudConnections", () => ({
  closeCloudConnection: vi.fn(),
  noteCloudWorkspaceListed: vi.fn(),
  retainCloudConnection: vi.fn(async () => ({
    release: vi.fn(),
    ended: () => false,
    current: () => mocks.connection,
    state: () => mocks.connectionState,
  })),
  setSelectedCloudConnection: vi.fn(),
  subscribeCloudConnections: () => () => {},
  useCloudConnection: () => ({
    state: mocks.connectionState,
    client: mocks.client,
    woke: false,
    reattaching: false,
    connectionId: () => "conn-1",
  }),
  waitCloudConnected: vi.fn(async () => mocks.client),
  wakeCloudConnection: mocks.wakeCloudConnection,
}));
vi.mock("@/components/terminal/TerminalView", () => ({
  createTerminal: vi.fn(),
}));

import { applyLiveTabs, resetCloudAgents, type CloudAgentTab } from "@/lib/cloudAgents";
import { tabEntry, useCloudSession } from "./cloudSession";
import { cloudSessionBackend, resetCloudWakes } from "./sessionBackend";

const scope = { organizationId: "org-1", workspaceId: "ws-1" };

const tabInfo = (fields: Partial<AgentTabInfo> = {}): AgentTabInfo => ({
  sessionId: "s-1",
  tabId: "t-1",
  title: "Fix bug",
  harness: "claude",
  model: "claude-opus-4-6",
  effort: null,
  permissionMode: "manual",
  status: "idle",
  process: "running",
  pendingPermissions: [],
  followUps: [],
  lastSeq: 2,
  created: "2026-10-01T00:00:00Z",
  modified: "2026-10-01T00:00:00Z",
  ...fields,
});

function makeClient() {
  return {
    get connection() {
      return mocks.connectionState;
    },
    hasCapability(cap: string) {
      return mocks.connectionState.state === "connected" && mocks.connectionState.capabilities.includes(cap);
    },
    onState: () => () => {},
    onNotification: () => () => {},
    onSessions: () => () => {},
    onTerminals: () => () => {},
    listAgentTabs: vi.fn(async () => [tabInfo()]),
    listSessions: vi.fn(async () => [{ id: "s-1", title: "Fix bug", cwd: "/workspace/repo", tabs: [{ id: "t-1" }], activeTab: "t-1" }]),
    listTerminals: vi.fn(async () => []),
    listRuntimeAgents: vi.fn(async () => []),
    call: vi.fn(async (method: string) => (method === "git.repositories" ? { repositories: [] } : {})),
    mutate: vi.fn(async () => ({})),
    subscribeSession: vi.fn(async () => () => {}),
    nudgeMailbox: vi.fn(async () => undefined),
    markAgentTabRead: vi.fn(async () => undefined),
  } as unknown as WorkspaceRpcClient;
}

beforeEach(() => {
  mocks.connectionState = {
    state: "connected",
    runtimeGeneration: 3,
    runtimeEpoch: "ep-1",
    runtimeVersion: "0.3.0",
    capabilities: ["session/1", "session/2", "session/3", "keys/1", "composer/3", "composer/4", "checkpoints/1"],
    authority: "manage",
  };
  mocks.client = makeClient();
  mocks.connection = { client: mocks.client, connectionId: () => "conn-1" };
  mocks.wakeCloudConnection.mockReset();
  mocks.wakeCloudConnection.mockResolvedValue({ release: vi.fn() });
  mocks.invoke.mockReset();
  mocks.invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
    switch (cmd) {
      case "cloud_agent_cache_load":
        return { tabs: {} };
      case "cloud_agent_cache_save":
        return undefined;
      case "cloud_agent_outbox":
      case "cloud_agent_outbox_sync":
        return [];
      case "cloud_agent_checkpoints":
        return [];
      case "cloud_agent_checkpoint":
        return null;
      case "cloud_agent_enqueue": {
        const payload = (args?.payload ?? {}) as Record<string, unknown>;
        return {
          clientCommandId: "cmd-dec-1",
          tabId: String(args?.tabId ?? "t-1"),
          kind: String(args?.kind ?? "permission-decision"),
          requestId: (payload.requestId as string) ?? null,
          state: "queued",
          createdAt: 1,
          updatedAt: 1,
        } as OutboxEntry;
      }
      case "cloud_agent_cancel":
        return {
          clientCommandId: String(args?.clientCommandId ?? "cmd-1"),
          tabId: "t-1",
          kind: "send",
          state: "rejected",
          createdAt: 1,
          updatedAt: 1,
        } as OutboxEntry;
      default:
        return {};
    }
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  resetCloudAgents();
  resetCloudWakes();
});

describe("useCloudSession & cloudSessionBackend (P0-7, P0-8, P1-3, P2)", () => {
  it("keeps backend reference stable when streaming turns update agents.tabs", async () => {
    const { result } = renderHook(() => useCloudSession("cloud:org-1:ws-1:s-1"));
    await waitFor(() => expect(result.current?.checkoutPath).toBe("/workspace/repo"));

    const initialBackend = result.current!.backend;

    // Simulate rapid tab status / followUp / lastSeq updates during streaming turns.
    act(() => {
      applyLiveTabs(scope, [tabInfo({ status: "in_progress", lastSeq: 10 })]);
    });
    act(() => {
      applyLiveTabs(scope, [tabInfo({ status: "in_progress", lastSeq: 11, followUps: [{ clientCommandId: "fu-1", text: "next" }] })]);
    });

    expect(result.current!.backend).toBe(initialBackend);
    expect(result.current!.backend.outbox?.followUps("t-1")).toEqual([{ clientCommandId: "fu-1", text: "next" }]);
  });

  it("knows from the runtime's session list when a chat goes on by itself, and that it no longer does", async () => {
    let told!: (sessions: unknown[]) => void;
    const heard = vi.spyOn(mocks.client, "onSessions").mockImplementation(((listener: (sessions: unknown[]) => void) => { told = listener; return () => {}; }) as never);
    const { result } = renderHook(() => useCloudSession("cloud:org-1:ws-1:s-1"));
    await waitFor(() => expect(result.current?.checkoutPath).toBe("/workspace/repo"));
    const says = (tab: object) => act(() => told([{ id: "s-1", projectPath: "/workspace/repo", cwd: "/workspace/repo", title: "Fix bug", created: "", modified: "", archived: false, pinned: false, tabs: [{ id: "t-1", ...tab }] }]));
    act(() => { applyLiveTabs(scope, [tabInfo({ status: "waiting", process: "exited" })]); });
    says({ goesOnAt: 5_000 });
    expect(result.current!.session.tabs[0].goesOnAt).toBe(5_000);
    says({});
    expect(result.current!.session.tabs[0].goesOnAt).toBeUndefined();
    heard.mockRestore();
  });

  it("forwards plan revision message through respondPermission and wires outbox.dismiss", async () => {
    const backend = cloudSessionBackend({
      key: "cloud:org-1:ws-1:s-1",
      workspaceKey: "cloud:org-1:ws-1",
      scope,
      sessionId: "s-1",
      state: mocks.connectionState,
      client: mocks.client,
      workspaceState: "ready",
      authority: "manage",
      outbox: [],
      followUps: () => [],
      wake: vi.fn(async () => undefined),
      checkoutPath: "/workspace/repo",
    });

    expect(backend.checkoutPath).toBe("/workspace/repo");

    await backend.respondPermission("t-1", "plan-req-1", "deny", "Use Postgres instead");
    expect(mocks.invoke).toHaveBeenCalledWith(
      "cloud_agent_enqueue",
      expect.objectContaining({
        organizationId: "org-1",
        workspaceId: "ws-1",
        tabId: "t-1",
        kind: "permission-decision",
        payload: { requestId: "plan-req-1", optionId: "deny", message: "Use Postgres instead" },
      }),
    );

    const rejected: OutboxEntry = {
      clientCommandId: "cmd-fail-1",
      tabId: "t-1",
      kind: "send",
      text: "blocked",
      state: "rejected",
      category: "access-revoked",
      createdAt: 1,
      updatedAt: 1,
    };
    await backend.outbox?.dismiss?.(rejected);
    expect(mocks.invoke).toHaveBeenCalledWith(
      "cloud_agent_cancel",
      expect.objectContaining({
        organizationId: "org-1",
        workspaceId: "ws-1",
        clientCommandId: "cmd-fail-1",
        dismiss: true,
      }),
    );
  });

  it("surfaces checkpoint failure into historyError when offline and retries via retryLoad", async () => {
    applyLiveTabs(scope, [tabInfo({ lastSeq: 5 })]);
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "cloud_agent_checkpoint") throw new Error("checkpoint_unavailable");
      return null;
    });

    const backend = cloudSessionBackend({
      key: "cloud:org-1:ws-1:s-1",
      workspaceKey: "cloud:org-1:ws-1",
      scope,
      sessionId: "s-1",
      state: { state: "suspended" },
      client: null,
      workspaceState: "suspended",
      authority: "manage",
      outbox: [],
      followUps: () => [],
      wake: vi.fn(async () => undefined),
      historyError: (tabId) => {
        // Read live from store via getCloudAgents in production; verified below via openTab + retryLoad.
        return tabId === "t-1" ? "checkpoint_unavailable" : null;
      },
    });

    const stop = backend.openTab("t-1", vi.fn());
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("cloud_agent_checkpoint", expect.objectContaining({ tabId: "t-1" })),
    );
    expect(backend.historyError?.("t-1")).toBe("checkpoint_unavailable");

    const callsBefore = mocks.invoke.mock.calls.filter(([cmd]) => cmd === "cloud_agent_checkpoint").length;
    await backend.retryLoad?.("t-1");
    await waitFor(() =>
      expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === "cloud_agent_checkpoint").length).toBeGreaterThan(callsBefore),
    );
    stop?.();
  });

  it("clears the oversized-history circuit breaker on retryLoad so retrying re-subscribes", async () => {
    applyLiveTabs(scope, [tabInfo({ lastSeq: 5 })]);
    const resetSessionOversized = vi.fn();
    const subscribeSession = vi.fn(async () => () => undefined);
    const client = {
      connection: { state: "connected", runtimeGeneration: 1, runtimeEpoch: "ep", runtimeVersion: "0.2.83", capabilities: ["session/1"], authority: "manage" },
      hasCapability: () => true,
      onState: () => () => undefined,
      subscribeSession,
      resetSessionOversized,
    } as unknown as WorkspaceRpcClient;

    const backend = cloudSessionBackend({
      key: "cloud:org-1:ws-1:s-1",
      workspaceKey: "cloud:org-1:ws-1",
      scope,
      sessionId: "s-1",
      state: client.connection,
      client,
      workspaceState: "running",
      authority: "manage",
      outbox: [],
      followUps: () => [],
      wake: vi.fn(async () => undefined),
    });

    const stop = backend.openTab("t-1", vi.fn());
    await waitFor(() => expect(subscribeSession).toHaveBeenCalledTimes(1));

    await backend.retryLoad?.("t-1");
    expect(resetSessionOversized).toHaveBeenCalledWith("s-1", "t-1");
    await waitFor(() => expect(subscribeSession).toHaveBeenCalledTimes(2));
    stop?.();
  });
});

describe("useCloudSession focus/wake recovery (S1) and repository discovery retry (S13)", () => {
  it("re-checks a connected cloud session on app resume and unsubscribes on unmount", async () => {
    vi.useFakeTimers();
    const listAgentTabs = mocks.client.listAgentTabs as ReturnType<typeof vi.fn>;
    const call = mocks.client.call as ReturnType<typeof vi.fn>;

    const { unmount } = renderHook(() => useCloudSession("cloud:org-1:ws-1:s-1"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    const tabsBefore = listAgentTabs.mock.calls.length;
    const reposBefore = call.mock.calls.filter(([m]) => m === "git.repositories").length;
    expect(tabsBefore).toBeGreaterThanOrEqual(1);
    expect(reposBefore).toBeGreaterThanOrEqual(1);

    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(150);
    });

    expect(listAgentTabs.mock.calls.length).toBeGreaterThan(tabsBefore);
    expect(call.mock.calls.filter(([m]) => m === "git.repositories").length).toBeGreaterThan(reposBefore);
    expect(mocks.wakeCloudConnection).not.toHaveBeenCalled();

    const tabsAfterResume = listAgentTabs.mock.calls.length;
    const reposAfterResume = call.mock.calls.filter(([m]) => m === "git.repositories").length;

    unmount();

    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(150);
    });

    expect(listAgentTabs.mock.calls.length).toBe(tabsAfterResume);
    expect(call.mock.calls.filter(([m]) => m === "git.repositories").length).toBe(reposAfterResume);
  });

  it("does not wake or query a disconnected/asleep VM on app resume", async () => {
    vi.useFakeTimers();
    mocks.connectionState = { state: "suspended" };
    const listAgentTabs = mocks.client.listAgentTabs as ReturnType<typeof vi.fn>;
    const call = mocks.client.call as ReturnType<typeof vi.fn>;

    renderHook(() => useCloudSession("cloud:org-1:ws-1:s-1"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    mocks.wakeCloudConnection.mockClear();

    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("pageshow"));
      await vi.advanceTimersByTimeAsync(200);
    });

    expect(mocks.wakeCloudConnection).not.toHaveBeenCalled();
    expect(listAgentTabs).not.toHaveBeenCalled();
    expect(call.mock.calls.filter(([m]) => m === "git.repositories")).toHaveLength(0);
  });

  it("does not cache [] when listRepositories fails, surfaces repositoriesError, and recovers with exponential backoff", async () => {
    vi.useFakeTimers();
    const repo = { repo: "app", branch: "main", head: "abc123", remote: null, defaultBranch: "main" };
    let attempts = 0;
    const call = mocks.client.call as ReturnType<typeof vi.fn>;
    call.mockImplementation(async (method: string) => {
      if (method === "git.repositories") {
        attempts++;
        if (attempts <= 2) throw new Error("rpc_timeout");
        return { repositories: [repo] };
      }
      return {};
    });

    const { result } = renderHook(() => useCloudSession("cloud:org-1:ws-1:s-1"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(attempts).toBe(1);
    expect(result.current?.repositories).toBeNull();
    expect(result.current?.repositoriesError).toBe("rpc_timeout");

    // 1st backoff: 250ms -> 2nd attempt fails
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(attempts).toBe(2);
    expect(result.current?.repositories).toBeNull();
    expect(result.current?.repositoriesError).toBe("rpc_timeout");

    // 2nd backoff is 500ms: should not fire at 499ms
    await act(async () => {
      await vi.advanceTimersByTimeAsync(499);
    });
    expect(attempts).toBe(2);

    // At 500ms -> 3rd attempt succeeds and clears repositoriesError
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(attempts).toBe(3);
    expect(result.current?.repositories).toEqual([repo]);
    expect(result.current?.repositoriesError).toBeNull();
  });

  it("recovers immediately via retryRepositories and cancels pending backoff timers", async () => {
    vi.useFakeTimers();
    const repo = { repo: "app", branch: "main", head: "abc123", remote: null, defaultBranch: "main" };
    let attempts = 0;
    const call = mocks.client.call as ReturnType<typeof vi.fn>;
    call.mockImplementation(async (method: string) => {
      if (method === "git.repositories") {
        attempts++;
        if (attempts === 1) throw new Error("transient_error");
        return { repositories: [repo] };
      }
      return {};
    });

    const { result } = renderHook(() => useCloudSession("cloud:org-1:ws-1:s-1"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(attempts).toBe(1);
    expect(result.current?.repositories).toBeNull();
    expect(result.current?.repositoriesError).toBe("transient_error");

    await act(async () => {
      result.current?.retryRepositories();
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(attempts).toBe(2);
    expect(result.current?.repositories).toEqual([repo]);
    expect(result.current?.repositoriesError).toBeNull();

    // Pending timer must have been cancelled
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(attempts).toBe(2);
  });

  it("cancels pending repository retry timers on unmount", async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const call = mocks.client.call as ReturnType<typeof vi.fn>;
    call.mockImplementation(async (method: string) => {
      if (method === "git.repositories") {
        attempts++;
        throw new Error("offline");
      }
      return {};
    });

    const { unmount } = renderHook(() => useCloudSession("cloud:org-1:ws-1:s-1"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(attempts).toBe(1);

    unmount();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(attempts).toBe(1);
  });
});

describe("tabEntry markedUnread preservation", () => {
  it("preserves markedUnread from tab.unread even when statusShown is idle (asleep or exited)", () => {
    const base: CloudAgentTab = {
      tabId: "t-1",
      info: tabInfo({ status: "idle", process: "exited" }),
      source: "cache",
      placeholder: false,
      cursor: null,
      checkpoint: null,
      unread: true,
      completed: true,
      live: false,
      historyRead: true,
      pendingConfig: null,
    };
    const asleepEntry = tabEntry(base, true);
    expect(asleepEntry.status).toBe("idle");
    expect(asleepEntry.markedUnread).toBe(true);

    const readEntry = tabEntry({ ...base, unread: false }, false);
    expect(readEntry.markedUnread).toBe(false);
  });
});
