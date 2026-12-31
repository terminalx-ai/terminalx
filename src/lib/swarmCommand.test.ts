import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listeners: new Map<string, Set<(event: { payload: unknown }) => void>>(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke,
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (eventName: string, handler: (event: { payload: unknown }) => void) => {
    let set = mocks.listeners.get(eventName);
    if (!set) {
      set = new Set();
      mocks.listeners.set(eventName, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
    };
  }),
}));

import {
  bootstrapSwarmFromCommand,
  buildSwarmCoordinatorPrompt,
  deriveSwarmTitle,
  getSessionSwarmInfo,
  notifySwarmLaunched,
  parseMachineTargetToken,
  parseSwarmCommand,
  refreshSessionSwarms,
  registerSwarmSnapshot,
  resetSwarmSessionCache,
  resolveEffectiveSwarmId,
  runningAgentsBeforeSwarmLaunch,
  setActiveSwarmId,
  subscribeSessionSwarms,
  swarmCommandProblem,
  swarmEventTargetsSession,
  toggleSwarmSlashPrefix,
} from "@/lib/swarmCommand";
import type { SwarmSnapshot } from "@/lib/swarmClient";

beforeEach(() => {
  mocks.invoke.mockReset();
});

describe("parseSwarmCommand", () => {
  it("returns null for non-/swarm messages and empty goal for bare /swarm", () => {
    expect(parseSwarmCommand("hello world")).toBeNull();
    expect(parseSwarmCommand("/goal build something")).toBeNull();
    expect(parseSwarmCommand("/swarms list")).toBeNull();

    expect(parseSwarmCommand("/swarm")).toEqual({ goal: "" });
    expect(parseSwarmCommand("   /SWARM   ")).toEqual({ goal: "" });
  });

  it("toggleSwarmSlashPrefix adds or removes the leading /swarm prefix cleanly", () => {
    expect(toggleSwarmSlashPrefix("")).toBe("/swarm ");
    expect(toggleSwarmSlashPrefix("   ")).toBe("/swarm ");
    expect(toggleSwarmSlashPrefix("Build auth")).toBe("/swarm Build auth");
    expect(toggleSwarmSlashPrefix("/swarm ")).toBe("");
    expect(toggleSwarmSlashPrefix("/swarm")).toBe("");
    expect(toggleSwarmSlashPrefix("/swarm Build auth")).toBe("Build auth");
    expect(toggleSwarmSlashPrefix("  /SWARM  Build auth")).toBe("Build auth");
    expect(toggleSwarmSlashPrefix("/swarm\n  indented code")).toBe("  indented code");
    expect(toggleSwarmSlashPrefix("/swarm --workers 3 Build auth")).toBe("Build auth");
  });

  it("parses goal plus optional --workers, --model, --target, and --title flags", () => {
    expect(parseSwarmCommand("/swarm Build X with parallel workers")).toEqual({
      goal: "Build X with parallel workers",
    });

    expect(
      parseSwarmCommand(
        '/swarm --workers 3 --model claude-sonnet-4-6 --target ssh:gpu-1 --title "Phase 3" Ship live swarm board',
      ),
    ).toEqual({
      goal: "Ship live swarm board",
      workerCount: 3,
      model: "claude-sonnet-4-6",
      machineTarget: { kind: "ssh", hostId: "gpu-1" },
      title: "Phase 3",
    });

    expect(
      parseSwarmCommand(
        "/swarm Refactor parser -w 2 -m gpt-5.4 --coordinator-model custom-coord --workspace branch --machine=vm:eu-runner",
      ),
    ).toEqual({
      goal: "Refactor parser",
      workerCount: 2,
      model: "gpt-5.4",
      coordinatorModel: "custom-coord",
      workspaceMode: "branch",
      machineTarget: { kind: "cloud-vm", hostId: "eu-runner" },
    });
  });

  it("parses machine target tokens across auto, local, machine, ssh, cloud, and cloud-vm", () => {
    expect(parseMachineTargetToken("auto")).toEqual({ kind: "auto", hostId: "auto" });
    expect(parseMachineTargetToken("local")).toEqual({ kind: "local", hostId: "local" });
    expect(parseMachineTargetToken("machine:mac-studio")).toEqual({ kind: "machine", hostId: "mac-studio" });
    expect(parseMachineTargetToken("ssh:mac-mini")).toEqual({ kind: "ssh", hostId: "mac-mini" });
    expect(parseMachineTargetToken("cloud:org-1:ws-42")).toEqual({ kind: "cloud-vm", hostId: "org-1:ws-42" });
    expect(parseMachineTargetToken("vm:west-1")).toEqual({ kind: "cloud-vm", hostId: "west-1" });
    expect(parseMachineTargetToken("cloud-vm:eu-2")).toEqual({ kind: "cloud-vm", hostId: "eu-2" });
  });

  it("validates empty goals and out-of-range worker counts", () => {
    expect(swarmCommandProblem("/swarm")).toBe("empty");
    expect(swarmCommandProblem("/swarm", true)).toBeNull();
    expect(swarmCommandProblem("/swarm --workers 0 Build X")).toBe("invalid_workers");
    expect(swarmCommandProblem("/swarm --workers abc Build X")).toBe("invalid_workers");
    expect(swarmCommandProblem("/swarm --workers 99 Build X")).toBe("invalid_workers");
    expect(swarmCommandProblem("/swarm --workers 4 Build X")).toBeNull();
    expect(swarmCommandProblem("ordinary message")).toBeNull();
  });

  it("parses --dir / --cwd / --root / --worktree to target another worktree (S4)", () => {
    expect(
      parseSwarmCommand('/swarm --dir "/worktrees/feature a" Ship feature A'),
    ).toEqual({
      goal: "Ship feature A",
      rootDir: "/worktrees/feature a",
    });

    expect(
      parseSwarmCommand("/swarm Fix parser --worktree=C:/Users/sample/worktrees/parser"),
    ).toEqual({
      goal: "Fix parser",
      rootDir: "C:/Users/sample/worktrees/parser",
    });

    expect(
      parseSwarmCommand("/swarm --cwd /worktrees/api --root /worktrees/override Run tests"),
    ).toEqual({
      goal: "Run tests",
      rootDir: "/worktrees/override",
    });
  });

  it("derives concise titles from long goals", () => {
    expect(deriveSwarmTitle("Short goal")).toBe("Short goal");
    expect(deriveSwarmTitle("Very long goal", "Custom Title")).toBe("Custom Title");
    const longGoal = "A".repeat(80);
    const derived = deriveSwarmTitle(longGoal);
    expect(derived.endsWith("…")).toBe(true);
    expect(derived.length).toBeLessThanOrEqual(56);
  });
});

describe("bootstrapSwarmFromCommand", () => {
  it("creates a swarm and spawns requested workers via Tauri commands", async () => {
    const initialSnapshot = {
      swarmId: "swarm-live-1",
      title: "Build search index",
      goal: "Build search index",
      rootDir: "/repo",
      workers: [],
      threads: [],
      messages: [],
      tasks: [],
      lastReadSeq: 0,
      createdAt: "2026-12-04T05:00:00Z",
      updatedAt: "2026-12-04T05:00:00Z",
    };

    const hydratedSnapshot = {
      ...initialSnapshot,
      workers: [{ id: "w1", name: "worker-1" }, { id: "w2", name: "worker-2" }],
    };

    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "swarm_create") return initialSnapshot;
      if (cmd === "swarm_add_worker") return { id: "w", name: "worker" };
      if (cmd === "swarm_get_snapshot") return hydratedSnapshot;
      throw new Error(`unexpected command: ${cmd}`);
    });

    const result = await bootstrapSwarmFromCommand(
      "/swarm Build search index --workers 2 --model gpt-5.4 --target ssh:build-1",
      { rootDir: "/repo" },
    );

    expect(result).toEqual(hydratedSnapshot);
    expect(mocks.invoke).toHaveBeenCalledWith("swarm_create", {
      title: "Build search index",
      goal: "Build search index",
      rootDir: "/repo",
    });
    expect(mocks.invoke).toHaveBeenCalledWith(
      "swarm_add_worker",
      expect.objectContaining({
        swarmId: "swarm-live-1",
        name: "worker-1",
        model: "gpt-5.4",
        workspaceMode: "inherit",
        machineTarget: { kind: "ssh", hostId: "build-1" },
      }),
    );
    expect(mocks.invoke).toHaveBeenCalledWith(
      "swarm_add_worker",
      expect.objectContaining({
        swarmId: "swarm-live-1",
        name: "worker-2",
        model: "gpt-5.4",
      }),
    );
    expect(mocks.invoke).toHaveBeenCalledWith("swarm_get_snapshot", {
      swarmId: "swarm-live-1",
    });
  });

  it("rejects bare /swarm with a helpful error", async () => {
    await expect(
      bootstrapSwarmFromCommand("/swarm", { rootDir: "/repo" }),
    ).rejects.toThrow(/Provide a goal/i);
  });

  it("uses --dir from /swarm command instead of options.rootDir (S4)", async () => {
    const initialSnapshot = {
      swarmId: "swarm-dir-1",
      title: "Work in other tree",
      goal: "Work in other tree",
      rootDir: "/worktrees/other",
      workers: [],
      threads: [],
      messages: [],
      tasks: [],
      lastReadSeq: 0,
      createdAt: "2026-12-04T05:00:00Z",
      updatedAt: "2026-12-04T05:00:00Z",
    };
    mocks.invoke.mockResolvedValueOnce(initialSnapshot);

    await bootstrapSwarmFromCommand("/swarm --dir /worktrees/other Work in other tree", {
      rootDir: "/repo",
    });

    expect(mocks.invoke).toHaveBeenCalledWith("swarm_create", {
      title: "Work in other tree",
      goal: "Work in other tree",
      rootDir: "/worktrees/other",
    });
  });
});

describe("runningAgentsBeforeSwarmLaunch (S9)", () => {
  it("reports no conflict when current tab and sibling tabs are idle", () => {
    const res = runningAgentsBeforeSwarmLaunch(
      [
        { id: "tab-1", title: "Main", status: "waiting" },
        { id: "tab-2", title: "Helper", status: "idle" },
      ],
      "tab-1",
      false,
    );
    expect(res).toEqual({ currentTabRunning: false, otherRunningTabs: [] });
  });

  it("detects when the current tab or sibling background tabs are running", () => {
    const res = runningAgentsBeforeSwarmLaunch(
      [
        { id: "tab-1", title: "Main", status: "in_progress" },
        { id: "tab-2", title: "Worker A", status: "in_progress" },
        { id: "tab-3", title: "Idle Tab", status: "waiting" },
      ],
      "tab-1",
      true,
    );
    expect(res.currentTabRunning).toBe(true);
    expect(res.otherRunningTabs).toEqual([{ id: "tab-2", title: "Worker A" }]);
  });
});

describe("buildSwarmCoordinatorPrompt", () => {
  it("builds AntiMatter V2 coordinator instructions with swarm tools, overview publishing, link, and forwarded hints", () => {
    const parsed = parseSwarmCommand(
      "/swarm Ship live board --workers 3 --model custom-worker --coordinator-model custom-coord --workspace share --target ssh:gpu-1",
    )!;
    const prompt = buildSwarmCoordinatorPrompt(parsed, {
      swarmId: "swarm-abc123",
      tabModel: "tab-default-model",
      rootDir: "/repo",
    });

    expect(prompt).toContain("@coordinator");
    expect(prompt).toContain("swarm-abc123");
    expect(prompt.match(/terminalx:\/\/swarm\/swarm-abc123/g)).toHaveLength(1);
    expect(prompt).toContain("Do not repeat the board link");
    expect(prompt).toContain("manage_swarm");
    expect(prompt).toContain("post_message");
    expect(prompt).toContain("read_board");
    expect(prompt).toContain("swarm_wait");
    expect(prompt).toContain("publish_overview");
    expect(prompt).toContain("non-overlapping file ownership");
    expect(prompt).toContain("Target worker count: 3");
    expect(prompt).toContain("Requested worker model: `custom-worker`");
    expect(prompt).toContain("Coordinator model: `custom-coord`");
    expect(prompt).toContain("Requested worker workspace mode: `share`");
    expect(prompt).toContain("Requested machine target: `ssh:gpu-1`");
    // Must not hardcode vendor model IDs when not specified
    const minimal = buildSwarmCoordinatorPrompt(parseSwarmCommand("/swarm Audit tests")!, {
      swarmId: "swarm-min",
      tabModel: null,
    });
    expect(minimal).not.toMatch(/claude-opus|claude-sonnet|gpt-5/i);
  });
});

describe("resolveEffectiveSwarmId", () => {
  function snapshot(
    swarmId: string,
    updatedAt: string,
    coordinatorState: string,
    tabId = "tab-1",
  ): SwarmSnapshot {
    return {
      swarmId,
      title: swarmId,
      goal: "goal",
      rootDir: "/repo",
      createdAt: updatedAt,
      updatedAt,
      tasks: [],
      messages: [],
      workers: [
        { name: "coordinator", state: coordinatorState, sessionId: "sess-1", tabId },
      ],
    } as unknown as SwarmSnapshot;
  }

  beforeEach(() => {
    setActiveSwarmId(null);
    resetSwarmSessionCache();
  });

  it("follows the tab's live swarm when the implicitly active swarm was replaced for the same tab", () => {
    registerSwarmSnapshot(snapshot("old", "2026-01-01T00:00:00Z", "killed"));
    registerSwarmSnapshot(snapshot("new", "2026-01-02T00:00:00Z", "waiting"));
    setActiveSwarmId("old");
    expect(resolveEffectiveSwarmId("old", "sess-1", "new")).toBe("new");
  });

  it("never redirects an older swarm the user opened explicitly", () => {
    registerSwarmSnapshot(snapshot("old", "2026-01-01T00:00:00Z", "killed"));
    registerSwarmSnapshot(snapshot("new", "2026-01-02T00:00:00Z", "waiting"));
    setActiveSwarmId("old", { explicit: true });
    expect(resolveEffectiveSwarmId("old", "sess-1", "new")).toBe("old");
    // A later implicit activation of the same swarm drops the explicit mark.
    setActiveSwarmId("old");
    expect(resolveEffectiveSwarmId("old", "sess-1", "new")).toBe("new");
  });

  it("keeps an explicitly selected swarm whose coordinator is still live", () => {
    registerSwarmSnapshot(snapshot("a", "2026-01-01T00:00:00Z", "waiting", "tab-a"));
    registerSwarmSnapshot(snapshot("b", "2026-01-02T00:00:00Z", "waiting", "tab-b"));
    expect(resolveEffectiveSwarmId("a", "sess-1", "b")).toBe("a");
  });

  it("keeps a finished swarm from another tab of the same session", () => {
    registerSwarmSnapshot(snapshot("a", "2026-01-01T00:00:00Z", "killed", "tab-a"));
    registerSwarmSnapshot(snapshot("b", "2026-01-02T00:00:00Z", "waiting", "tab-b"));
    expect(resolveEffectiveSwarmId("a", "sess-1", "b")).toBe("a");
  });

  it("follows supersededBy transitively across consecutive tasks (Task 1 -> Task 2 -> Task 3)", () => {
    const t1 = { ...snapshot("t1", "2026-01-01T00:00:00Z", "stopped"), supersededBy: "t2" } as SwarmSnapshot;
    const t2 = { ...snapshot("t2", "2026-01-02T00:00:00Z", "stopped"), supersededBy: "t3" } as SwarmSnapshot;
    const t3 = snapshot("t3", "2026-01-03T00:00:00Z", "waiting");
    registerSwarmSnapshot(t1);
    registerSwarmSnapshot(t2);
    registerSwarmSnapshot(t3);
    setActiveSwarmId("t1");
    expect(resolveEffectiveSwarmId("t1", "sess-1", "t3")).toBe("t3");
  });

  it("never leaks an explicitly activated swarm from one session into another session even before snapshot hydration", () => {
    setActiveSwarmId("swarm-unhydrated", { explicit: true, sessionId: "sess-a" });
    expect(resolveEffectiveSwarmId("swarm-unhydrated", "sess-a", null)).toBe("swarm-unhydrated");
    expect(resolveEffectiveSwarmId("swarm-unhydrated", "sess-b", null)).toBeNull();
    expect(resolveEffectiveSwarmId("swarm-unhydrated", "sess-b", "swarm-b")).toBe("swarm-b");
  });

  it("scopes notifySwarmLaunched activeSwarmId to the launching session so other sessions never inherit it", () => {
    const remoteOrNoWorkerSidSnap = {
      swarmId: "swarm-launch-a",
      title: "Launch A",
      goal: "Goal A",
      rootDir: "/repo",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      tasks: [],
      messages: [],
      workers: [{ name: "coordinator", state: "working" }],
    } as unknown as SwarmSnapshot;
    notifySwarmLaunched(remoteOrNoWorkerSidSnap, "sess-a");
    expect(resolveEffectiveSwarmId("swarm-launch-a", "sess-a", null)).toBe("swarm-launch-a");
    expect(resolveEffectiveSwarmId("swarm-launch-a", "sess-b", null)).toBeNull();
  });

  it("prevents cross-host remote and local-vs-remote session ID collisions", () => {
    setActiveSwarmId("swarm-cloud-a", { explicit: true, sessionId: "cloud:org-1:ws-1:sess-1" });
    expect(resolveEffectiveSwarmId("swarm-cloud-a", "cloud:org-1:ws-1:sess-1", null)).toBe("swarm-cloud-a");
    expect(resolveEffectiveSwarmId("swarm-cloud-a", "cloud:org-2:ws-2:sess-1", null)).toBeNull();
    expect(resolveEffectiveSwarmId("swarm-cloud-a", "sess-1", null)).toBeNull();

    const launched = {
      swarmId: "swarm-evt-1",
      title: "Event",
      goal: "Goal",
      rootDir: "/repo",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      tasks: [],
      messages: [],
      workers: [],
      launchedSessionId: "cloud:org-1:ws-1:sess-1",
    } as unknown as SwarmSnapshot;
    expect(swarmEventTargetsSession(launched, "cloud:org-1:ws-1:sess-1")).toBe(true);
    expect(swarmEventTargetsSession(launched, "cloud:org-2:ws-2:sess-1")).toBe(false);
    expect(swarmEventTargetsSession(launched, "sess-1")).toBe(false);
  });
});

describe("session swarm board event invalidation and in-flight refresh coalescing", () => {
  beforeEach(() => {
    mocks.listeners.clear();
    setActiveSwarmId(null);
    resetSwarmSessionCache();
  });

  it("refreshes a swarm created via MCP without /swarm even when an earlier refresh was in flight", async () => {
    let resolveFirstList!: (value: unknown) => void;
    let listCallCount = 0;

    mocks.invoke.mockImplementation((cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "swarm_list") {
        listCallCount += 1;
        if (listCallCount === 1) {
          return new Promise((resolve) => {
            resolveFirstList = resolve;
          });
        }
        return Promise.resolve([
          {
            swarmId: "swarm-mcp-1",
            title: "MCP Swarm",
            goal: "Started without /swarm",
            rootDir: "/Users/dev/june",
            workerCount: 2,
            activeWorkerCount: 1,
            messageCount: 1,
            latestSeq: 1,
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:01Z",
          },
        ]);
      }
      if (cmd === "swarm_get_snapshot" && args?.swarmId === "swarm-mcp-1") {
        return Promise.resolve({
          swarmId: "swarm-mcp-1",
          title: "MCP Swarm",
          goal: "Started without /swarm",
          rootDir: "/Users/dev/june",
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:01Z",
          tasks: [],
          threads: [],
          messages: [],
          lastReadSeq: 0,
          workers: [
            {
              name: "coordinator",
              role: "Coordinator",
              state: "waiting",
              sessionId: "sess-june",
              tabId: "tab-1",
              workspaceMode: "inherit",
              lastPostSeq: 0,
            },
            {
              name: "srv-1900",
              role: "Worker",
              state: "working",
              sessionId: "sess-june",
              tabId: "tab-2",
              workspaceMode: "share",
              lastPostSeq: 0,
            },
          ],
        });
      }
      return Promise.resolve([]);
    });

    const unsub = subscribeSessionSwarms(() => {});
    await Promise.resolve();

    // Start an initial refresh that returns empty (before MCP created the swarm).
    const firstRefresh = refreshSessionSwarms("sess-june");
    await vi.waitFor(() => {
      expect(listCallCount).toBe(1);
    });

    // While the first refresh is still in flight, MCP creates a swarm and emits swarmCreated.
    const boardHandlers = mocks.listeners.get("swarm_board_event");
    expect(boardHandlers?.size).toBeGreaterThan(0);
    for (const handler of boardHandlers ?? []) {
      handler({
        payload: {
          kind: "swarmCreated",
          swarmId: "swarm-mcp-1",
          title: "MCP Swarm",
          goal: "Started without /swarm",
        },
      });
    }

    // Complete the stale first list with empty results.
    resolveFirstList([]);
    await firstRefresh;

    // The queued dirty refresh must have re-run and discovered swarm-mcp-1 for sess-june.
    expect(listCallCount).toBe(2);
    const info = getSessionSwarmInfo("sess-june");
    expect(info.swarmId).toBe("swarm-mcp-1");
    expect(info.workerTabIds.has("tab-2")).toBe(true);
    unsub();
  });

  it("never loses a session's team while it is read again, also when an agent changes during that read", async () => {
    let updated = 0;
    let answer: (() => void)[] = [];
    let slow = false;
    const snapshot = () => ({ swarmId: "swarm-busy", title: "Busy", goal: "", rootDir: "/repo", threads: [], tasks: [], messages: [], lastReadSeq: 0, createdAt: "2026-12-05T10:00:00Z", updatedAt: `2026-12-05T10:00:0${updated}Z`,
      workers: [{ id: "m-c", name: "coordinator", role: "", model: "", state: "waiting", ownedSlice: "", sessionId: "sess-busy", tabId: "tab-c", machineTarget: { kind: "local", hostId: "local" } }] });
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "swarm_list") return [{ swarmId: "swarm-busy", title: "Busy", goal: "", rootDir: "/repo", workerCount: 1, activeWorkerCount: 0, messageCount: 0, latestSeq: 0, createdAt: "2026-12-05T10:00:00Z", updatedAt: `2026-12-05T10:00:0${updated}Z` }];
      if (cmd !== "swarm_get_snapshot") throw new Error(`unexpected command: ${cmd}`);
      if (slow) await new Promise<void>((resolve) => answer.push(resolve));
      return snapshot();
    });
    const seen = new Set<string | null>();
    const unsubscribe = subscribeSessionSwarms(() => seen.add(getSessionSwarmInfo("sess-busy").swarmId));
    try {
      await refreshSessionSwarms("sess-busy");
      expect(getSessionSwarmInfo("sess-busy").swarmId).toBe("swarm-busy");
      await vi.waitFor(() => expect(mocks.listeners.get("swarm_board_event")?.size).toBeGreaterThan(0));
      seen.clear();
      slow = true;
      const change = (state: string) => {
        updated += 1;
        for (const handler of mocks.listeners.get("swarm_board_event") ?? []) handler({ payload: { kind: "memberStateChanged", swarmId: "swarm-busy", name: "coordinator", state } });
      };
      change("working");
      await vi.waitFor(() => expect(answer).toHaveLength(1));
      // The turn ends while the first change is still read.
      change("waiting");
      slow = false;
      for (const resolve of answer.splice(0)) resolve();
      const reads = () => mocks.invoke.mock.calls.filter(([cmd]) => cmd === "swarm_get_snapshot");
      await vi.waitFor(() => expect(reads().length).toBeGreaterThanOrEqual(3));
      // Each start and end of a turn asks for this: never the whole board, which can be many megabytes.
      expect(reads().every(([, args]) => (args as { withMessages?: boolean }).withMessages === false)).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(getSessionSwarmInfo("sess-busy").swarmId).toBe("swarm-busy");
      expect(seen.has(null)).toBe(false);
    } finally {
      answer = [];
      unsubscribe();
    }
  });

  it("invalidates the local-prefixed snapshot cache key on memberAdded events", async () => {
    let snapshotFetches = 0;
    const summary = {
      swarmId: "swarm-live-1",
      title: "Live",
      goal: "Goal",
      rootDir: "/repo",
      workerCount: 1,
      activeWorkerCount: 1,
      messageCount: 0,
      latestSeq: 0,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    };

    mocks.invoke.mockImplementation((cmd: string) => {
      if (cmd === "swarm_list") return Promise.resolve([summary]);
      if (cmd === "swarm_get_snapshot") {
        snapshotFetches += 1;
        return Promise.resolve({
          ...summary,
          tasks: [],
          threads: [],
          messages: [],
          lastReadSeq: 0,
          workers:
            snapshotFetches === 1
              ? [{ name: "coordinator", role: "Coordinator", state: "waiting", sessionId: "sess-1", tabId: "t1", workspaceMode: "inherit", lastPostSeq: 0 }]
              : [
                  { name: "coordinator", role: "Coordinator", state: "waiting", sessionId: "sess-1", tabId: "t1", workspaceMode: "inherit", lastPostSeq: 0 },
                  { name: "w1", role: "Worker", state: "working", sessionId: "sess-1", tabId: "t2", workspaceMode: "inherit", lastPostSeq: 0 },
                ],
        });
      }
      return Promise.resolve([]);
    });

    const unsub = subscribeSessionSwarms(() => {});
    await Promise.resolve();
    await refreshSessionSwarms("sess-1");
    expect(snapshotFetches).toBe(1);
    expect(getSessionSwarmInfo("sess-1").workerTabIds.size).toBe(0);

    // Even if summary signature has not changed, memberAdded must evict `local\0swarm-live-1` and re-fetch.
    for (const handler of mocks.listeners.get("swarm_board_event") ?? []) {
      handler({
        payload: {
          kind: "memberAdded",
          swarmId: "swarm-live-1",
          member: { name: "w1", state: "working" },
        },
      });
    }
    await vi.waitFor(() => {
      expect(snapshotFetches).toBe(2);
      expect(getSessionSwarmInfo("sess-1").workerTabIds.has("t2")).toBe(true);
    });
    unsub();
  });
});
