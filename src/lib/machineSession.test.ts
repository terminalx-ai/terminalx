// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MachineProject, RuntimeSession, WorkspaceConnectionState, WorkspaceRpcClient } from "@terminalx/portable/workspace";
import type { RemoteRepository } from "@terminalx/portable/workspaceGit";

const machineMocks = vi.hoisted(() => ({
  connectionState: {
    state: "connected",
    runtimeGeneration: 1,
    runtimeEpoch: "ep-1",
    runtimeVersion: "0.3.0",
    capabilities: ["session/1", "session/2", "git/1", "fs/1"],
    authority: "manage",
  } as WorkspaceConnectionState,
  projectCall: vi.fn(),
  client: null as unknown as WorkspaceRpcClient,
  stateListeners: new Set<(state: WorkspaceConnectionState) => void>(),
  session: { id: "s1", projectId: "p1", cwd: "/Users/me/code/terminalx", title: "Session 1", tabs: [], activeTab: null } as Partial<RuntimeSession>,
  tabs: [] as unknown[],
}));

vi.mock("@/components/terminal/TerminalView", () => ({ createTerminal: vi.fn() }));
vi.mock("@/lib/theme", () => ({ useTheme: () => ({ resolvedMode: "dark" }) }));
vi.mock("@/lib/cloudModels", () => ({ useRuntimeModels: () => null }));
vi.mock("@/lib/cloudAgents", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/cloudAgents")>();
  return {
    ...actual,
    closeCloudAgentTab: vi.fn(async () => undefined),
    loadCloudAgents: vi.fn(async () => undefined),
    markCloudAgentsOffline: vi.fn(),
    reconcileCloudAgents: vi.fn(async () => undefined),
    syncLiveTabs: vi.fn(async () => undefined),
    useCloudAgents: () => ({ tabs: machineMocks.tabs, outbox: [], liveListed: true }),
    watchLiveTabs: () => () => {},
  };
});
vi.mock("@/lib/cloudTerminals", () => ({
  closeCloudTerminal: vi.fn(async () => undefined),
  createCloudTerminal: vi.fn(async () => ({ id: "term-1" })),
  followCloudTerminals: () => () => {},
  sessionTerminals: () => [],
  syncCloudTerminals: vi.fn(async () => undefined),
  useCloudTerminals: () => ({ terminals: [], listed: true }),
}));
vi.mock("@/lib/workspaceFiles", () => ({
  cloudFileSource: vi.fn(() => ({ dispose: vi.fn() })),
  registerFileSource: vi.fn(() => () => {}),
}));
vi.mock("@/lib/machineCatalog", () => ({
  machineAgentScope: (machineId: string) => ({ organizationId: `machine:${machineId}`, workspaceId: machineId }),
  useMachineProjects: () => ({
    entry: {
      projects: [{ projectId: "p1", name: "terminalx", path: "/Users/me/code/terminalx", kind: "git", defaultBranch: "main", archived: false }],
      sessions: [machineMocks.session],
    },
  }),
}));
vi.mock("@/lib/machineConnections", () => ({
  useMachineConnections: () => ({}),
  machineConnection: () => ({
    machine: { id: "m1", name: "Mac mini" },
    state: { state: "direct" },
    connection: { client: machineMocks.client, connectionId: () => "m-conn-1" },
  }),
}));

const { machinePortsOffered, machineSendBlocked, resetMachinePortsGrants, sessionFilesBase, sessionRepository, useMachineSession, worktreeInProject } = await import("./machineSession");

const project = { projectId: "p1", name: "terminalx", path: "/Users/me/code/terminalx", kind: "git", defaultBranch: "main", archived: false } as MachineProject;
const session = (cwd: string) => ({ id: "s1", projectId: "p1", cwd }) as RuntimeSession;
const repository = (repo: string): RemoteRepository => ({ repo, branch: null, head: null, remote: null, defaultBranch: null });
const repositories = [repository("."), repository(".raccoon/worktrees/read"), repository("/Users/me/worktrees/elsewhere")];

describe("where a machine session's worktree is in its project (PRO-347)", () => {
  it.each([
    ["the project's own folder", "/Users/me/code/terminalx", "."],
    ["a trailing slash on either", "/Users/me/code/terminalx/", "."],
    ["a worktree inside it", "/Users/me/code/terminalx/.raccoon/worktrees/read", ".raccoon/worktrees/read"],
    ["a sibling folder sharing the prefix", "/Users/me/code/terminalx-server", null],
    ["a worktree outside the project", "/Users/me/worktrees/read", null],
    ["a path that climbs out", "/Users/me/code/terminalx/../other", null],
  ])("%s", (_name, cwd, expected) => {
    expect(worktreeInProject(project.path, cwd)).toBe(expected);
  });

  it("is unknown without both paths", () => {
    expect(worktreeInProject(null, "/a")).toBeNull();
    expect(worktreeInProject("/a", undefined)).toBeNull();
  });
});

describe("the repository Changes shows for a machine session", () => {
  it("is the session's worktree inside the project", () => {
    expect(sessionRepository(repositories, project, session("/Users/me/code/terminalx/.raccoon/worktrees/read"))).toBe(".raccoon/worktrees/read");
  });

  it("is a worktree outside the project by the absolute path git.repositories names", () => {
    expect(sessionRepository(repositories, project, session("/Users/me/worktrees/elsewhere"))).toBe("/Users/me/worktrees/elsewhere");
  });

  it("uses the closest containing worktree for a session in a subfolder", () => {
    const nested = ".raccoon/worktrees/read/nested";
    const withNested = [...repositories, repository(nested)];
    expect(sessionRepository(withNested, project, session(`${project.path}/${nested}/src`))).toBe(nested);
    expect(sessionRepository(withNested, project, session(`${project.path}/${nested}-other/src`))).toBe(".raccoon/worktrees/read");
    expect(sessionRepository(repositories, project, session("/Users/me/worktrees/elsewhere/src"))).toBe("/Users/me/worktrees/elsewhere");
    expect(sessionRepository(repositories, project, session("/Users/me/worktrees/elsewhere-other/src"))).toBeNull();
  });

  it("uses a default for a project with no session loaded", () => {
    expect(sessionRepository(repositories, project, null)).toBe(".");
    expect(sessionRepository([repository("lib")], project, null)).toBe("lib");
    expect(sessionRepository([], project, null)).toBeNull();
  });
});

describe("where a machine session's Files are rooted (PRO-405)", () => {
  it.each([
    ["project root", project.path, "", ""],
    ["project subfolder", `${project.path}/src`, "src", ""],
    ["internal worktree root", `${project.path}/.raccoon/worktrees/read`, ".raccoon/worktrees/read", ".raccoon/worktrees/read"],
    ["internal worktree subfolder", `${project.path}/.raccoon/worktrees/read/src/lib`, ".raccoon/worktrees/read/src/lib", ".raccoon/worktrees/read"],
    ["external worktree root", "/Users/me/worktrees/elsewhere", null, "/Users/me/worktrees/elsewhere"],
    ["external worktree subfolder", "/Users/me/worktrees/elsewhere/src/lib/", null, "/Users/me/worktrees/elsewhere"],
    ["unlisted external folder", "/Users/me/worktrees/elsewhere-other/src", null, null],
    ["external cwd with parent traversal", "/Users/me/worktrees/elsewhere/../other", null, null],
  ])("resolves the %s before and after repository discovery", (_name, cwd, loading, populated) => {
    expect(sessionFilesBase(null, project, session(cwd))).toBe(loading);
    expect(sessionFilesBase(repositories, project, session(cwd))).toBe(populated);
  });

  it("waits for a session and uses its internal cwd even when Git discovery returns no repositories", () => {
    expect(sessionFilesBase([], project, session("/Users/me/worktrees/elsewhere"))).toBeNull();
    expect(sessionFilesBase([], project, session("/Users/me/code/terminalx/.raccoon/worktrees/read"))).toBe(".raccoon/worktrees/read");
    expect(sessionFilesBase(null, project, null)).toBeNull();
  });

  it("uses the runtime's canonical path for both Files and Changes when the cwd uses an alias", () => {
    const fileRoot = "/Users/me/worktrees/elsewhere";
    const aliased = { ...session("/Users/me/worktree-alias/elsewhere/src"), fileRoot, fileRepository: fileRoot };
    expect(sessionFilesBase(null, project, aliased)).toBe(fileRoot);
    expect(sessionFilesBase(repositories, project, aliased)).toBe(aliased.fileRoot);
    expect(sessionRepository(repositories, project, aliased)).toBe("/Users/me/worktrees/elsewhere");
  });

  it.each(["/Users/me/worktrees/late", ".raccoon/worktrees/late"])("uses %s even when the repository list omits it", (fileRoot) => {
    const beyondLimit = { ...session("unused"), fileRoot, fileRepository: fileRoot };
    expect(sessionFilesBase(repositories, project, beyondLimit)).toBe(fileRoot);
    expect(sessionRepository(repositories, project, beyondLimit)).toBe(fileRoot);
  });

  it("uses Files at a folder project without a Git repository", () => {
    const folder = { ...session(project.path), fileRoot: "", fileRepository: null };
    expect(sessionFilesBase(null, project, folder)).toBe("");
    expect(sessionRepository(repositories, project, folder)).toBeNull();
  });

  it("does not open the project for a removed checkout", () => {
    const removed = { ...session("/Users/me/worktrees/elsewhere"), fileRoot: null };
    expect(sessionFilesBase(repositories, project, removed)).toBeNull();
    expect(sessionRepository(repositories, project, removed)).toBeNull();
  });
});

describe("sending while the machine is away", () => {
  it("is blocked until it is connected, naming the machine (21.09)", () => {
    expect(machineSendBlocked("Mac mini", { state: "reconnecting", attempt: 1, reason: "network", retryInMs: 1000 })).toBe("Can't send until Mac mini is back");
    expect(machineSendBlocked("Mac mini", { state: "idle" })).toBe("Can't send until Mac mini is back");
    expect(
      machineSendBlocked("Mac mini", { state: "connected", runtimeGeneration: 1, runtimeVersion: "0.2.33", capabilities: [], authority: "manage" }),
    ).toBeNull();
  });
});

describe("the Ports tab and forward chip of a machine session (PRO-355)", () => {
  const connected = (capabilities: string[]) => ({ state: "connected", runtimeGeneration: 1, runtimeEpoch: "e1", runtimeVersion: "0.3.0", capabilities, authority: "manage" }) as const;
  const reconnecting = { state: "reconnecting", attempt: 1, reason: "closed", retryInMs: 1000 } as const;

  it("is offered while the machine grants ports/1, and stays through a reconnect: its forwards wait for it", () => {
    resetMachinePortsGrants();
    expect(machinePortsOffered("m1", { state: "idle" })).toBe(false);
    expect(machinePortsOffered("m1", connected(["pty/1", "ports/1"]))).toBe(true);
    expect(machinePortsOffered("m1", reconnecting)).toBe(true);
    expect(machinePortsOffered("m1", { state: "idle" })).toBe(true);
    // Another machine's grant is its own.
    expect(machinePortsOffered("m2", reconnecting)).toBe(false);
  });

  it("is not offered for a machine without ports/1 (an older TerminalX), connected or away", () => {
    resetMachinePortsGrants();
    expect(machinePortsOffered("old", connected(["pty/1", "fs/1"]))).toBe(false);
    expect(machinePortsOffered("old", reconnecting)).toBe(false);
    // Updated, it grants ports/1 on its next connection; an update that drops it again hides them again.
    expect(machinePortsOffered("old", connected(["pty/1", "ports/1"]))).toBe(true);
    expect(machinePortsOffered("old", connected(["pty/1"]))).toBe(false);
  });
});

describe("useMachineSession repository discovery retry (S13)", () => {
  beforeEach(() => {
    machineMocks.session = { id: "s1", projectId: "p1", cwd: "/Users/me/code/terminalx", title: "Session 1", tabs: [], activeTab: null };
    machineMocks.stateListeners.clear();
    machineMocks.connectionState = {
      state: "connected",
      runtimeGeneration: 1,
      runtimeEpoch: "ep-1",
      runtimeVersion: "0.3.0",
      capabilities: ["session/1", "session/2", "git/1", "fs/1"],
      authority: "manage",
    };
    machineMocks.projectCall.mockReset();
    const projectClient = {
      get connection() {
        return machineMocks.connectionState;
      },
      hasCapability: (cap: string) => machineMocks.connectionState.state === "connected" && machineMocks.connectionState.capabilities.includes(cap),
      call: machineMocks.projectCall,
    };
    machineMocks.client = {
      get connection() {
        return machineMocks.connectionState;
      },
      hasCapability: (cap: string) => machineMocks.connectionState.state === "connected" && machineMocks.connectionState.capabilities.includes(cap),
      onState: (cb: (state: WorkspaceConnectionState) => void) => {
        machineMocks.stateListeners.add(cb);
        cb(machineMocks.connectionState);
        return () => machineMocks.stateListeners.delete(cb);
      },
      forProject: () => projectClient,
    } as unknown as WorkspaceRpcClient;
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("does not cache [] when listRepositories fails, surfaces repositoriesError, and recovers with exponential backoff", async () => {
    vi.useFakeTimers();
    const repo = repository(".");
    let attempts = 0;
    machineMocks.projectCall.mockImplementation(async (method: string) => {
      if (method === "git.repositories") {
        attempts++;
        if (attempts <= 2) throw new Error("machine_git_busy");
        return { repositories: [repo] };
      }
      return {};
    });

    const { result } = renderHook(() => useMachineSession("machine:m1:p1:s1"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(attempts).toBe(1);
    expect(result.current?.repositories).toBeNull();
    expect(result.current?.repositoriesError).toBe("machine_git_busy");

    // 1st backoff: 250ms -> 2nd attempt fails
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(attempts).toBe(2);
    expect(result.current?.repositories).toBeNull();
    expect(result.current?.repositoriesError).toBe("machine_git_busy");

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
    const repo = repository(".");
    let attempts = 0;
    machineMocks.projectCall.mockImplementation(async (method: string) => {
      if (method === "git.repositories") {
        attempts++;
        if (attempts === 1) throw new Error("rpc_unavailable");
        return { repositories: [repo] };
      }
      return {};
    });

    const { result } = renderHook(() => useMachineSession("machine:m1:p1:s1"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(attempts).toBe(1);
    expect(result.current?.repositories).toBeNull();
    expect(result.current?.repositoriesError).toBe("rpc_unavailable");

    await act(async () => {
      result.current?.retryRepositories();
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(attempts).toBe(2);
    expect(result.current?.repositories).toEqual([repo]);
    expect(result.current?.repositoriesError).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(attempts).toBe(2);
  });

  it("cancels pending repository retry timers on disconnect and unmount", async () => {
    vi.useFakeTimers();
    let attempts = 0;
    machineMocks.projectCall.mockImplementation(async (method: string) => {
      if (method === "git.repositories") {
        attempts++;
        throw new Error("offline");
      }
      return {};
    });

    const { result, unmount } = renderHook(() => useMachineSession("machine:m1:p1:s1"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(attempts).toBe(1);
    expect(result.current?.repositoriesError).toBe("offline");

    // Simulate disconnect
    await act(async () => {
      machineMocks.connectionState = { state: "reconnecting", attempt: 1, reason: "closed", retryInMs: 1000 };
      for (const cb of machineMocks.stateListeners) cb(machineMocks.connectionState);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current?.repositoriesError).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(attempts).toBe(1);

    unmount();
  });

  it("exposes the linked issue from the machine session and clears it when unlinked", () => {
    const issue = { provider: "linear" as const, id: "i7", identifier: "ENG-7", title: "Fix the date", url: "https://linear.app/acme/issue/ENG-7" };
    machineMocks.session = { id: "s1", projectId: "p1", cwd: "/Users/me/code/terminalx", title: "Session 1", tabs: [], activeTab: null, issue };
    const { result, rerender } = renderHook(() => useMachineSession("machine:m1:p1:s1"));
    expect(result.current?.session.issue).toEqual(issue);

    machineMocks.session = { ...machineMocks.session, issue: null };
    rerender();
    expect(result.current?.session.issue).toBeUndefined();
  });

  it("shows a failed turn as one that ended unread, so that opening the chat tells the machine it was read", () => {
    const info = { sessionId: "s1", tabId: "t1", title: "Chat", harness: "claude", model: "opus", effort: null, permissionMode: "auto", status: "waiting", process: "exited", pendingPermissions: [], followUps: [], lastSeq: 4, created: "", modified: "" };
    machineMocks.tabs = [{ tabId: "t1", info, historyRead: true }] as unknown as typeof machineMocks.tabs;
    machineMocks.session = { id: "s1", projectId: "p1", cwd: "/Users/me/code/terminalx", title: "Session 1", tabs: [{ id: "t1", turnFailed: true }], activeTab: null } as unknown as typeof machineMocks.session;
    const { result, rerender } = renderHook(() => useMachineSession("machine:m1:p1:s1"));
    expect(result.current?.session.tabs[0]).toMatchObject({ status: "completed", turnFailed: true });
    // At work again: the list may be older than the tab.
    machineMocks.tabs = [{ tabId: "t1", info: { ...info, status: "in_progress", process: "running" }, historyRead: true }] as unknown as typeof machineMocks.tabs;
    rerender();
    expect(result.current?.session.tabs[0].status).toBe("in_progress");
    expect(result.current?.session.tabs[0].turnFailed).toBeUndefined();
    machineMocks.tabs = [];
  });

  it("knows from the machine's session list when a chat goes on by itself", () => {
    const info = { sessionId: "s1", tabId: "t1", title: "Chat", harness: "claude", model: "opus", effort: null, permissionMode: "auto", status: "waiting", process: "exited", pendingPermissions: [], followUps: [], lastSeq: 4, created: "", modified: "" };
    machineMocks.tabs = [{ tabId: "t1", info, historyRead: true }] as unknown as typeof machineMocks.tabs;
    machineMocks.session = { id: "s1", projectId: "p1", cwd: "/Users/me/code/terminalx", title: "Session 1", tabs: [{ id: "t1", goesOnAt: 5_000 }], activeTab: null } as unknown as typeof machineMocks.session;
    const { result, rerender } = renderHook(() => useMachineSession("machine:m1:p1:s1"));
    expect(result.current?.session.tabs[0].goesOnAt).toBe(5_000);
    machineMocks.session = { ...machineMocks.session, tabs: [{ id: "t1" }] } as unknown as typeof machineMocks.session;
    rerender();
    expect(result.current?.session.tabs[0].goesOnAt).toBeUndefined();
    machineMocks.tabs = [];
  });

  it("exposes tab historyError through the session backend so failed machine history surfaces instead of spinning forever", async () => {
    machineMocks.tabs = [
      {
        tabId: "t1",
        info: {
          sessionId: "s1",
          tabId: "t1",
          harness: "antigravity",
          status: "idle",
          created: "2026-12-26T00:00:00Z",
          modified: "2026-12-26T00:00:00Z",
          lastSeq: 1072,
          pendingPermissions: [],
        },
        source: "live",
        placeholder: false,
        cursor: null,
        checkpoint: null,
        unread: false,
        completed: false,
        live: false,
        historyRead: false,
        historyError: "This conversation is too large for this machine to load live.",
        pendingConfig: null,
      },
    ];
    try {
      const { result } = renderHook(() => useMachineSession("machine:m1:p1:s1"));
      expect(result.current?.backend.historyError?.("t1")).toBe("This conversation is too large for this machine to load live.");
      expect(result.current?.backend.historyError?.("other")).toBeNull();
    } finally {
      machineMocks.tabs = [];
    }
  });

  it("keeps retryLoad wired to openTab after cloudAgents publishes historyError", async () => {
    const { applyLiveTabs, resetCloudAgents } = await import("@/lib/cloudAgents");
    resetCloudAgents();
    const subscribeSession = vi.fn(async () => () => undefined);
    const resetSessionOversized = vi.fn();
    machineMocks.client = {
      ...machineMocks.client,
      subscribeSession,
      resetSessionOversized,
    } as unknown as WorkspaceRpcClient;
    const scope = { organizationId: "machine:m1", workspaceId: "m1" };
    applyLiveTabs(scope, [
      {
        sessionId: "s1",
        tabId: "t1",
        harness: "antigravity",
        title: "Tab 1",
        status: "idle",
        model: "gemini-4-neon",
        effort: null,
        permissionMode: "bypassPermissions",
        created: "2026-12-26T00:00:00Z",
        modified: "2026-12-26T00:00:00Z",
        lastSeq: 1072,
        pendingPermissions: [],
        followUps: [],
        process: "not-started",
      },
    ]);
    const makeTab = (historyError: string | null) => ({
      tabId: "t1",
      info: {
        sessionId: "s1",
        tabId: "t1",
        harness: "antigravity",
        status: "idle",
        created: "2026-12-26T00:00:00Z",
        modified: "2026-12-26T00:00:00Z",
        lastSeq: 1072,
        pendingPermissions: [],
      },
      source: "live",
      placeholder: false,
      cursor: null,
      checkpoint: null,
      unread: false,
      completed: false,
      live: false,
      historyRead: false,
      historyError,
      pendingConfig: null,
    });
    machineMocks.tabs = [makeTab(null)];
    try {
      const { result, rerender } = renderHook(() => useMachineSession("machine:m1:p1:s1"));
      const stop = result.current?.backend.openTab("t1", vi.fn());
      await act(async () => {
        await Promise.resolve();
      });
      expect(subscribeSession).toHaveBeenCalledTimes(1);

      // Simulate cloudAgents publishing historyError without changing backend.key / backend.generation.
      machineMocks.tabs = [makeTab("This conversation is too large for this machine to load live.")];
      rerender();
      expect(result.current?.backend.historyError?.("t1")).toBe("This conversation is too large for this machine to load live.");

      // Clicking Retry must clear the oversized circuit breaker and re-subscribe through openTab's retry handle.
      await act(async () => {
        await result.current?.backend.retryLoad?.("t1");
        await Promise.resolve();
      });
      expect(resetSessionOversized).toHaveBeenCalledWith("s1", "t1");
      expect(subscribeSession).toHaveBeenCalledTimes(2);
      stop?.();
    } finally {
      machineMocks.tabs = [];
      resetCloudAgents();
    }
  });
});
