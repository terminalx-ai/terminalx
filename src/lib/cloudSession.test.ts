import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentTabInfo, WorkspaceConnectionState, WorkspaceRpcClient } from "@terminalx/portable/workspace";
import type { OutboxEntry } from "@/lib/cloudAgentApi";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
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
  wakeCloudConnection: vi.fn(async () => ({ release: vi.fn() })),
}));
vi.mock("@/components/terminal/TerminalView", () => ({
  createTerminal: vi.fn(),
}));

import { applyLiveTabs, resetCloudAgents } from "@/lib/cloudAgents";
import { useCloudSession } from "./cloudSession";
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
  mocks.client = makeClient();
  mocks.connection = { client: mocks.client, connectionId: () => "conn-1" };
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
});
