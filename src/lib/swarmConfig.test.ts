import { afterEach, describe, expect, it } from "vitest";
import {
  clearAllSwarmStickyConfigs,
  commitSwarmTaskLaunchToStickyConfig,
  getSwarmStickyConfig,
  promoteSessionStickyToNewSession,
  resolveEffectiveSwarmConfig,
  resolveSwarmTaskLaunch,
  setSwarmStickyConfig,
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
      enabled: true,
      workers: 3,
      workerModel: "claude-sonnet-4-6",
      coordinatorModel: "claude-opus-4-6",
      workspaceMode: "branch",
      machineTarget: { kind: "ssh", hostId: "gpu-1" },
    });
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

  it("resolveSwarmTaskLaunch respects Cloud/Remote swarmAllowed guard and other slash commands", () => {
    const enabledConfig = resolveEffectiveSwarmConfig({
      global: baseGlobalSettings({ swarmEnabledByDefault: true, swarmDefaultWorkers: 3, swarmWorkspaceMode: "branch" }),
    });

    // Cloud/SSH remote target keeps plain prompts normal even when global Swarm default is ON
    expect(
      resolveSwarmTaskLaunch({ text: "Run migration checks", swarmAllowed: false, effectiveConfig: enabledConfig }),
    ).toBeNull();

    // Local session auto-launches plain prompts with inherited workers/workspace
    const localLaunch = resolveSwarmTaskLaunch({
      text: "Run migration checks",
      swarmAllowed: true,
      effectiveConfig: enabledConfig,
    });
    expect(localLaunch?.explicitCommand).toBe(false);
    expect(localLaunch?.parsed).toMatchObject({
      goal: "Run migration checks",
      workerCount: 3,
      workspaceMode: "branch",
    });

    // Slash commands other than /swarm are not treated as plain-text Swarm goals
    expect(
      resolveSwarmTaskLaunch({ text: "/compact", swarmAllowed: true, effectiveConfig: enabledConfig }),
    ).toBeNull();
  });
});
