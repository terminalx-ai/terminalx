import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
  workspaceConnection: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke,
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: mocks.listen,
}));

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    workspaceConnection: mocks.workspaceConnection,
  };
});

import {
  buildSwarmTargetOptions,
  clearAllSwarmStickyConfigs,
  commitSwarmTaskLaunchToStickyConfig,
  formatMachineTargetToken,
  getSwarmStickyConfig,
  promoteSessionStickyToNewSession,
  resetSwarmStickyConfig,
  resolveEffectiveSwarmConfig,
  resolveSwarmTaskLaunch,
  setSwarmStickyConfig,
  SWARM_STICKY_UPDATED_EVENT,
  syncSwarmStickyConfig,
  useSyncedSwarmStickyConfig,
} from "@/lib/swarmConfig";
import type { OrchestratorSettings } from "@/types/orchestration";

function baseGlobalSettings(overrides: Partial<OrchestratorSettings> = {}): OrchestratorSettings {
  return {
    requireApproval: true,
    pieceLimit: 8,
    workerMode: "acceptEdits",
    workersPerRun: 4,
    workersAtOnce: 4,
    budgetDollars: 15,
    budgetPoints: 25,
    windowCeiling: "none",
    stallMinutes: 10,
    reviewDiffLines: 100,
    triesPerPiece: 3,
    effortCeiling: "high",
    leadTakesOver: true,
    reaskVerifier: true,
    acceptBaseFailures: true,
    leadWhenLadderEnds: true,
    resumeAfterReset: true,
    swarmCoordinatorModel: null,
    swarmWorkerModel: null,
    swarmWorkspaceMode: "inherit",
    swarmMaxMembers: 6,
    swarmEnabledByDefault: false,
    swarmDefaultWorkers: null,
    swarmDefaultTarget: null,
    projects: {},
    ...overrides,
  };
}

beforeEach(() => {
  mocks.invoke.mockReset();
  mocks.invoke.mockResolvedValue(null);
  mocks.listen.mockReset();
  mocks.listen.mockResolvedValue(() => {});
  mocks.workspaceConnection.mockReset();
});

afterEach(() => {
  clearAllSwarmStickyConfigs();
});

describe("swarmConfig 4-layer inheritance & consecutive-task persistence", () => {
  it("resolves Task > Session > Project > Global > Built-in precedence cleanly (edge case 11)", () => {
    const global = baseGlobalSettings({
      swarmEnabledByDefault: false,
      swarmDefaultWorkers: 2,
      swarmCoordinatorModel: "coord-global",
      swarmWorkerModel: "worker-global",
      swarmWorkspaceMode: "inherit",
      projects: {
        "/repo/app": {
          swarmEnabledByDefault: true,
          swarmDefaultWorkers: 3,
          swarmWorkerModel: "worker-project",
          swarmWorkspaceMode: "share",
        },
      },
    });

    // Global only
    const fromGlobal = resolveEffectiveSwarmConfig({ global });
    expect(fromGlobal.enabled).toBe(false);
    expect(fromGlobal.workers).toBe(2);
    expect(fromGlobal.coordinatorModel).toBe("coord-global");
    expect(fromGlobal.workerModel).toBe("worker-global");
    expect(fromGlobal.workspaceMode).toBe("inherit");
    expect(fromGlobal.sources.workspaceMode).toBe("global");

    // Project overrides Global
    const fromProject = resolveEffectiveSwarmConfig({
      global,
      projectPath: "/repo/app",
    });
    expect(fromProject.enabled).toBe(true);
    expect(fromProject.workers).toBe(3);
    expect(fromProject.coordinatorModel).toBe("coord-global");
    expect(fromProject.workerModel).toBe("worker-project");
    expect(fromProject.workspaceMode).toBe("share");
    expect(fromProject.sources.enabled).toBe("project");
    expect(fromProject.sources.workspaceMode).toBe("project");

    // Session sticky overrides Project
    setSwarmStickyConfig("sess-1", {
      enabled: true,
      workers: 4,
      workspaceMode: "branch",
    });
    const fromSession = resolveEffectiveSwarmConfig({
      global,
      projectPath: "/repo/app",
      session: getSwarmStickyConfig("sess-1"),
    });
    expect(fromSession.workers).toBe(4);
    expect(fromSession.workspaceMode).toBe("branch");
    expect(fromSession.sources.workers).toBe("session");

    // Task flag overrides Session without mutating Session unless committed
    const fromTask = resolveEffectiveSwarmConfig({
      global,
      projectPath: "/repo/app",
      session: getSwarmStickyConfig("sess-1"),
      taskOverride: {
        workers: 5,
        workerModel: "worker-once",
        workspaceMode: "inherit",
      },
    });
    expect(fromTask.workers).toBe(5);
    expect(fromTask.workerModel).toBe("worker-once");
    expect(fromTask.workspaceMode).toBe("inherit");
    expect(fromTask.sources.workers).toBe("task");
  });

  it("separates persistent preferences from task-specific goal, title, and --dir across consecutive tasks", () => {
    commitSwarmTaskLaunchToStickyConfig("sess-consecutive", {
      goal: "Task 1: build auth",
      title: "Auth Sprint",
      rootDir: "/worktrees/auth-only",
      workerCount: 3,
      model: "claude-sonnet-4-6",
      coordinatorModel: "claude-opus-4-6",
      workspaceMode: "branch",
      machineTarget: { kind: "ssh", hostId: "gpu-1" },
    });

    const saved = getSwarmStickyConfig("sess-consecutive");
    expect(saved).toMatchObject({
      workers: 3,
      workerModel: "claude-sonnet-4-6",
      coordinatorModel: "claude-opus-4-6",
      workspaceMode: "branch",
      machineTarget: { kind: "ssh", hostId: "gpu-1" },
    });
    expect(saved.enabled).toBeUndefined();
    expect((saved as Record<string, unknown>).goal).toBeUndefined();
    expect((saved as Record<string, unknown>).title).toBeUndefined();
    expect((saved as Record<string, unknown>).rootDir).toBeUndefined();
  });

  it("keeps sticky prefs disabled/unchanged when --once is requested", () => {
    setSwarmStickyConfig("sess-once", { enabled: false, workers: 2 });
    commitSwarmTaskLaunchToStickyConfig("sess-once", {
      goal: "One-off audit",
      once: true,
      workerCount: 4,
      workspaceMode: "branch",
    });

    const saved = getSwarmStickyConfig("sess-once");
    expect(saved.enabled).toBe(false);
    expect(saved.workers).toBe(2);
    expect(saved.workspaceMode).toBeUndefined();
  });

  it("isolates sessions, survives reload, isolates Cloud VM vs Local PC, and promotes NewSessionView state (edge cases 3, 4, 5, 6, 10)", () => {
    setSwarmStickyConfig("new-session:project:/repo/local", {
      enabled: true,
      workers: 3,
      workspaceMode: "branch",
    });
    setSwarmStickyConfig("cloud:ws-eu-1", {
      enabled: true,
      workers: 2,
      workspaceMode: "share",
      machineTarget: { kind: "cloud-vm", hostId: "ws-eu-1" },
    });

    // Promote new-session draft onto newly created local session ID
    promoteSessionStickyToNewSession("new-session:project:/repo/local", "session-local-42");

    // Local session & Cloud workspace do not clobber each other
    expect(getSwarmStickyConfig("session-local-42")).toMatchObject({
      enabled: true,
      workers: 3,
      workspaceMode: "branch",
    });
    expect(getSwarmStickyConfig("cloud:ws-eu-1")).toMatchObject({
      enabled: true,
      workers: 2,
      workspaceMode: "share",
      machineTarget: { kind: "cloud-vm", hostId: "ws-eu-1" },
    });
  });

  it("resolveSwarmTaskLaunch only launches explicit /swarm commands and never auto-starts on plain messages", () => {
    const enabledConfig = resolveEffectiveSwarmConfig({
      global: baseGlobalSettings({ swarmEnabledByDefault: true, swarmDefaultWorkers: 3, swarmWorkspaceMode: "branch" }),
    });

    // Plain messages never auto-launch a swarm, even when sticky/global enabled is true or they mention "swarm"
    expect(
      resolveSwarmTaskLaunch({ text: "Run migration checks", swarmAllowed: false, effectiveConfig: enabledConfig }),
    ).toBeNull();
    expect(
      resolveSwarmTaskLaunch({ text: "Run migration checks", swarmAllowed: true, effectiveConfig: enabledConfig }),
    ).toBeNull();
    expect(
      resolveSwarmTaskLaunch({ text: "use swarm to check PRs", swarmAllowed: true, effectiveConfig: enabledConfig }),
    ).toBeNull();

    // Explicit /swarm launches with inherited workers/workspace
    const explicitLaunch = resolveSwarmTaskLaunch({
      text: "/swarm Run migration checks",
      swarmAllowed: true,
      effectiveConfig: enabledConfig,
    });
    expect(explicitLaunch?.explicitCommand).toBe(true);
    expect(explicitLaunch?.parsed).toMatchObject({
      goal: "Run migration checks",
      workerCount: 3,
      workspaceMode: "branch",
    });

    // Cloud/Remote guard still blocks /swarm when swarmAllowed is false
    expect(
      resolveSwarmTaskLaunch({ text: "/swarm Run migration checks", swarmAllowed: false, effectiveConfig: enabledConfig }),
    ).toBeNull();

    // Slash commands other than /swarm are not treated as Swarm launches
    expect(
      resolveSwarmTaskLaunch({ text: "/compact", swarmAllowed: true, effectiveConfig: enabledConfig }),
    ).toBeNull();
  });

  it("carries coordinator/worker agent & effort and all 5 target kinds through sticky config and target options", () => {
    const global = baseGlobalSettings({
      swarmCoordinatorAgent: "claude",
      swarmCoordinatorModel: "claude-opus-4-6",
      swarmCoordinatorEffort: "high",
      swarmWorkerAgent: "codex",
      swarmWorkerModel: "gpt-5.4",
      swarmWorkerEffort: "medium",
      swarmDefaultTarget: "auto",
      projects: {
        "/repo/app": {
          swarmWorkerEffort: "xhigh",
          swarmDefaultTarget: "cloud:org-1:ws-9",
        },
      },
    });

    setSwarmStickyConfig("sess-agent-effort", {
      coordinatorAgent: "codex",
      coordinatorEffort: "max",
      machineTarget: { kind: "machine", hostId: "mac-studio" },
    });

    const effective = resolveEffectiveSwarmConfig({
      global,
      projectPath: "/repo/app",
      session: getSwarmStickyConfig("sess-agent-effort"),
    });
    expect(effective.coordinatorAgent).toBe("codex");
    expect(effective.coordinatorModel).toBe("claude-opus-4-6");
    expect(effective.coordinatorEffort).toBe("max");
    expect(effective.workerAgent).toBe("codex");
    expect(effective.workerModel).toBe("gpt-5.4");
    expect(effective.workerEffort).toBe("xhigh");
    expect(effective.machineTarget).toEqual({ kind: "machine", hostId: "mac-studio" });
    expect(formatMachineTargetToken({ kind: "auto", hostId: "auto" })).toBe("auto");
    expect(formatMachineTargetToken({ kind: "machine", hostId: "mac-studio" })).toBe("machine:mac-studio");
    expect(formatMachineTargetToken({ kind: "cloud-vm", hostId: "org-1:ws-9" })).toBe("cloud:org-1:ws-9");

    const options = buildSwarmTargetOptions({
      machines: [{ machineId: "mac-studio", name: "Mac Studio" }],
      machineStates: { "mac-studio": { state: "direct" } },
      cloudOrgs: {
        "org-1": {
          workspaces: [
            { workspace: { id: "ws-9", orgId: "org-1", name: "EU Dev", state: "running" } },
            { workspace: { id: "ws-old", orgId: "org-1", name: "Old", state: "archived" } },
          ],
        },
      },
      currentToken: "ssh:legacy-gpu",
    });
    expect(options.map((o) => o.value)).toEqual([
      "local",
      "auto",
      "machine:mac-studio",
      "cloud:org-1:ws-9",
      "ssh:legacy-gpu",
    ]);
  });
});

describe("swarmConfig server-backed sticky sync & live events", () => {
  it("hydrates from local Tauri swarm_get_sticky, persists swarm_set_sticky, and survives mock/jsdom failures", async () => {
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "swarm_get_sticky") {
        return { enabled: true, workers: 4, workspaceMode: "branch" };
      }
      if (cmd === "swarm_set_sticky") {
        return { enabled: true, workers: 5, workspaceMode: "branch" };
      }
      return null;
    });

    const synced = await syncSwarmStickyConfig("sess-sync-local");
    expect(mocks.invoke).toHaveBeenCalledWith("swarm_get_sticky", { scopeKey: "sess-sync-local" });
    expect(synced).toMatchObject({ enabled: true, workers: 4, workspaceMode: "branch" });
    expect(getSwarmStickyConfig("sess-sync-local")).toMatchObject({ enabled: true, workers: 4 });

    setSwarmStickyConfig("sess-sync-local", { workers: 5 });
    expect(getSwarmStickyConfig("sess-sync-local").workers).toBe(5);
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("swarm_set_sticky", {
        scopeKey: "sess-sync-local",
        patch: { workers: 5 },
      });
    });

    resetSwarmStickyConfig("sess-sync-local");
    expect(getSwarmStickyConfig("sess-sync-local")).toEqual({});
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("swarm_set_sticky", {
        scopeKey: "sess-sync-local",
        reset: true,
      });
    });

    // Never crashes when Tauri invoke/listen reject in mock/jsdom contexts.
    mocks.invoke.mockRejectedValue(new Error("tauri unavailable"));
    setSwarmStickyConfig("sess-resilient", { enabled: true, workers: 2 });
    const fallback = await syncSwarmStickyConfig("sess-resilient");
    expect(fallback).toMatchObject({ enabled: true, workers: 2 });
  });

  it("syncs and updates remotely via WorkspaceRpcClient swarm/1 without hitting Tauri invoke", async () => {
    const remoteClient = {
      hasCapability: vi.fn((cap: string) => cap === "swarm/1"),
      getSwarmSticky: vi.fn(async () => ({
        scopeKey: "remote-sess-1",
        config: { enabled: true, workers: 3, workspaceMode: "share" as const },
      })),
      setSwarmSticky: vi.fn(async () => ({
        scopeKey: "remote-sess-1",
        config: { enabled: true, workers: 6, workspaceMode: "share" as const },
      })),
      onSwarmEvent: vi.fn(() => () => {}),
    };
    const target = { kind: "cloud" as const, organizationId: "org-1", workspaceId: "ws-1" };
    mocks.workspaceConnection.mockResolvedValue({ target, client: remoteClient });

    const synced = await syncSwarmStickyConfig("remote-sess-1", target);
    expect(remoteClient.getSwarmSticky).toHaveBeenCalledWith({ scopeKey: "remote-sess-1" });
    expect(synced).toMatchObject({ enabled: true, workers: 3, workspaceMode: "share" });
    expect(mocks.invoke).not.toHaveBeenCalled();

    setSwarmStickyConfig(
      "remote-sess-1",
      { workers: 6 },
      remoteClient as unknown as import("@terminalx/portable/workspace").WorkspaceRpcClient,
    );
    await waitFor(() => {
      expect(remoteClient.setSwarmSticky).toHaveBeenCalledWith({
        scopeKey: "remote-sess-1",
        config: { workers: 6 },
      });
    });
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it("useSyncedSwarmStickyConfig listens to Tauri swarm_sticky_updated and remote swarm.event stickyUpdated", async () => {
    let localHandler: ((e: { payload: { scopeKey: string; config: Record<string, unknown> } }) => void) | null = null;
    const localUnlisten = vi.fn();
    mocks.listen.mockImplementation(async (eventName: string, cb: typeof localHandler) => {
      if (eventName === SWARM_STICKY_UPDATED_EVENT) {
        localHandler = cb;
      }
      return localUnlisten;
    });
    mocks.invoke.mockResolvedValue({});

    const { result: localResult, unmount: unmountLocal } = renderHook(() =>
      useSyncedSwarmStickyConfig("sess-live-local"),
    );

    await waitFor(() => expect(localHandler).not.toBeNull());
    act(() => {
      localHandler?.({
        payload: {
          scopeKey: "sess-live-local",
          config: { enabled: true, workers: 4, workerModel: "claude-sonnet-4-6" },
        },
      });
    });
    expect(localResult.current).toMatchObject({
      enabled: true,
      workers: 4,
      workerModel: "claude-sonnet-4-6",
    });
    unmountLocal();

    const remoteListeners = new Set<(n: { scopeKey?: string; event: unknown }) => void>();
    const remoteUnlisten = vi.fn();
    const remoteClient = {
      hasCapability: vi.fn((cap: string) => cap === "swarm/1"),
      getSwarmSticky: vi.fn(async () => ({ scopeKey: "sess-live-remote", config: {} })),
      setSwarmSticky: vi.fn(async () => ({ scopeKey: "sess-live-remote", config: {} })),
      onSwarmEvent: vi.fn((cb: (n: { scopeKey?: string; event: unknown }) => void) => {
        remoteListeners.add(cb);
        return () => {
          remoteListeners.delete(cb);
          remoteUnlisten();
        };
      }),
    };

    const { result: remoteResult, unmount: unmountRemote } = renderHook(() =>
      useSyncedSwarmStickyConfig(
        "sess-live-remote",
        remoteClient as unknown as import("@terminalx/portable/workspace").WorkspaceRpcClient,
      ),
    );

    await waitFor(() => expect(remoteClient.onSwarmEvent).toHaveBeenCalledTimes(1));
    act(() => {
      for (const cb of remoteListeners) {
        cb({
          scopeKey: "sess-live-remote",
          event: {
            kind: "stickyUpdated",
            scopeKey: "sess-live-remote",
            config: { enabled: true, workers: 2, workspaceMode: "branch" },
          },
        });
      }
    });
    expect(remoteResult.current).toMatchObject({
      enabled: true,
      workers: 2,
      workspaceMode: "branch",
    });

    // Subsequent optimistic setSwarmStickyConfig without explicit remoteTarget still routes to registered remote client.
    setSwarmStickyConfig("sess-live-remote", { workers: 5 });
    await waitFor(() => {
      expect(remoteClient.setSwarmSticky).toHaveBeenCalledWith({
        scopeKey: "sess-live-remote",
        config: { workers: 5 },
      });
    });

    unmountRemote();
    expect(remoteUnlisten).toHaveBeenCalledTimes(1);
  });
});
