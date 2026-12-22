import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceRpcClient } from "@terminalx/portable/workspace";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  agentStop: vi.fn(),
  agentSend: vi.fn(),
  agentPrepareContinuation: vi.fn(),
  createSession: vi.fn(),
  transferProject: vi.fn(),
  listTransferTargets: vi.fn(),
  fetchFleetPlacementPreview: vi.fn(),
  selectSession: vi.fn(),
  selectCloudSession: vi.fn(),
  upsertSession: vi.fn(),
  startSessionIn: vi.fn(),
  startMachineSessionIn: vi.fn(),
  startCloudSessionIn: vi.fn(),
  openCloudWorkspace: vi.fn(),
  selectSessionTab: vi.fn(),
  setDraft: vi.fn(),
  applyEvent: vi.fn(),
}));

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    invoke: mocks.invoke,
    agent: {
      ...actual.agent,
      stop: mocks.agentStop,
      send: mocks.agentSend,
      prepareContinuation: mocks.agentPrepareContinuation,
    },
    api: {
      ...actual.api,
      createSession: mocks.createSession,
    },
  };
});

vi.mock("@/lib/projectTransfer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/projectTransfer")>();
  return {
    ...actual,
    transferProject: mocks.transferProject,
    listTransferTargets: mocks.listTransferTargets,
  };
});

vi.mock("@/lib/fleetPlacement", () => ({
  fetchFleetPlacementPreview: mocks.fetchFleetPlacementPreview,
}));

vi.mock("@/lib/sessions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sessions")>();
  return {
    ...actual,
    selectSession: mocks.selectSession,
    selectCloudSession: mocks.selectCloudSession,
    upsertSession: mocks.upsertSession,
    startSessionIn: mocks.startSessionIn,
    startMachineSessionIn: mocks.startMachineSessionIn,
    startCloudSessionIn: mocks.startCloudSessionIn,
    openCloudWorkspace: mocks.openCloudWorkspace,
  };
});

vi.mock("@/lib/terminal", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/terminal")>();
  return {
    ...actual,
    selectSessionTab: mocks.selectSessionTab,
  };
});

vi.mock("@/lib/drafts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/drafts")>();
  return {
    ...actual,
    setDraft: mocks.setDraft,
  };
});

vi.mock("@/lib/agentEvents", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/agentEvents")>();
  return {
    ...actual,
    applyEvent: mocks.applyEvent,
  };
});

vi.mock("@/lib/cloudCatalog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/cloudCatalog")>();
  return {
    ...actual,
    getCloudCatalog: () => ({ orgs: {} }),
    findCloudWorkspace: () => null,
  };
});

import {
  cancelCrossDeviceHandoffConflict,
  continueSessionOnDevice,
  isSourceTabFenced,
  unfenceSourceTab,
  type HandoffProgress,
  type HandoffSource,
} from "./crossDeviceHandoff";
import type { AntiClobberConflict } from "./projectTransfer";

const LOCAL_SOURCE: HandoffSource = {
  kind: "local",
  path: "/repo/worktrees/feat",
  projectName: "terminalx-app",
  title: "Ship handoff",
  branch: "feat/handoff",
  sessionId: "sess-1",
  tabId: "tab-1",
  currentAgent: "codex",
  currentModel: "gpt-6",
  currentEffort: "high",
  permissionMode: "default",
};

function makeMachineClient(createAgentTab = vi.fn()) {
  return {
    connection: { state: "connected" },
    hasCapability: () => true,
    createAgentTab,
    prepareContinuation: vi.fn(),
    closeAgentTab: vi.fn(),
  } as unknown as WorkspaceRpcClient;
}

beforeEach(() => {
  Object.values(mocks).forEach((fn) => fn.mockReset());
  unfenceSourceTab(LOCAL_SOURCE.tabId);
  mocks.agentStop.mockResolvedValue(undefined);
  mocks.agentPrepareContinuation.mockResolvedValue({
    sessionId: "sess-1",
    tabId: "tab-1",
    title: "Ship handoff",
    provider: "codex",
    providerSessionId: "p-1",
    cwd: "/repo/worktrees/feat",
    sourceActive: false,
    transcriptPath: "/tmp/transcript.jsonl",
    fullUnavailableReason: null,
    lastPrompt: "Continue the build",
    lastUpdate: "Tests pass locally",
    partialCapture: "Working on handoff",
  });
});

afterEach(() => {
  unfenceSourceTab(LOCAL_SOURCE.tabId);
});

describe("continueSessionOnDevice", () => {
  it("resolves 'auto' via fleet placement, fences source tab, transfers artifacts, and launches machine session with switched model", async () => {
    mocks.invoke.mockRejectedValueOnce(new Error("unknown command sessions_handoff_device"));
    const createAgentTab = vi.fn(async () => ({ sessionId: "remote-sess-9", tabId: "remote-tab-9" }));
    const client = makeMachineClient(createAgentTab);

    mocks.fetchFleetPlacementPreview.mockResolvedValueOnce({
      recommendedTarget: "machine:studio-1",
      recommendedHostId: "studio-1",
      explanation: "Selected Studio Mac (LAN · 10% CPU)",
      computedAtMs: Date.now(),
      candidates: [
        {
          hostId: "studio-1",
          targetToken: "machine:studio-1",
          kind: "machine",
          label: "Studio Mac",
          online: true,
          route: "lan",
          activeTurns: 0,
          availableAgents: ["claude", "codex"],
          eligible: true,
          explanation: "LAN · 10% CPU",
        },
      ],
    });

    mocks.listTransferTargets.mockReturnValue([
      {
        id: "machine:studio-1",
        kind: "machine",
        name: "Studio Mac",
        routeLabel: "Direct",
        available: true,
        existingProject: { name: "terminalx-app", projectId: "proj-42" },
        destination: {
          kind: "machine",
          machineId: "studio-1",
          machineName: "Studio Mac",
          targetProjectId: "proj-42",
          client,
        },
      },
    ]);

    mocks.transferProject.mockImplementationOnce(async (opts) => {
      opts.onProgress?.({ phase: "streaming", message: "Transferring 50%…", percent: 50 });
      return {
        projectName: "terminalx-app",
        worktreePath: "/srv/terminalx-app",
        branch: "feat/handoff",
        hasUncommitted: true,
        destinationKind: "machine",
        machineProject: { projectId: "proj-42", name: "terminalx-app", path: "/srv/terminalx-app" },
        conversationCarried: true,
        continuationPrompt: "Transfer summary",
      };
    });

    const phases: HandoffProgress["phase"][] = [];
    const result = await continueSessionOnDevice({
      source: LOCAL_SOURCE,
      target: "auto",
      targetAgent: "claude",
      targetModel: "claude-opus-4-6",
      targetEffort: "medium",
      contextMode: "full",
      onProgress: (p) => phases.push(p.phase),
    });

    expect(result).toMatchObject({
      status: "completed",
      targetToken: "machine:studio-1",
      targetLabel: "Studio Mac",
      destinationKind: "machine",
      sessionId: "remote-sess-9",
      tabId: "remote-tab-9",
      agent: "claude",
      model: "claude-opus-4-6",
      effort: "medium",
      usedBackendCommand: false,
      fencedSourceTabId: "tab-1",
    });
    expect(isSourceTabFenced("tab-1")).toBe(true);
    expect(mocks.agentStop).toHaveBeenCalledWith("sess-1", "tab-1");
    expect(mocks.fetchFleetPlacementPreview).toHaveBeenCalledWith({
      requiredAgent: "claude",
      excludeTargets: ["local"],
    });
    expect(mocks.transferProject).toHaveBeenCalledWith(
      expect.objectContaining({
        includeSessionArtifacts: true,
        includeConversation: true,
        skipHandoffNavigation: true,
      }),
    );
    expect(createAgentTab).toHaveBeenCalledWith(
      expect.objectContaining({
        agent: "claude",
        model: "claude-opus-4-6",
        effort: "medium",
        projectId: "proj-42",
        useWorktree: false,
        cwd: "/srv/terminalx-app",
      }),
    );
    expect(mocks.selectCloudSession).toHaveBeenCalledWith("machine:studio-1:proj-42:remote-sess-9");
    expect(phases).toEqual(["fencing", "resolving", "resolving", "transferring", "transferring", "launching", "done"]);
  });

  it("uses backend sessions_handoff_device command directly when available", async () => {
    mocks.listTransferTargets.mockReturnValue([]);
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "sessions_handoff_device") {
        return {
          status: "completed",
          targetToken: "cloud:org-1:ws-7",
          targetLabel: "GPU Sandbox",
          destinationKind: "cloud",
          sessionId: "cloud-sess-7",
          tabId: "cloud-tab-7",
          projectName: "terminalx-app",
          worktreePath: "/workspace/terminalx-app",
          branch: "feat/handoff",
          agent: "codex",
          model: "gpt-6",
          effort: "high",
          conversationCarried: true,
        };
      }
      return { ok: true };
    });

    const result = await continueSessionOnDevice({
      source: LOCAL_SOURCE,
      target: "cloud:org-1:ws-7",
    });

    expect(mocks.invoke).toHaveBeenCalledWith(
      "sessions_handoff_device",
      expect.objectContaining({
        sessionId: "sess-1",
        tabId: "tab-1",
        target: "cloud:org-1:ws-7",
        includeSessionArtifacts: true,
        includeConversation: true,
      }),
    );
    expect(mocks.transferProject).not.toHaveBeenCalled();
    expect(mocks.selectCloudSession).toHaveBeenCalledWith("cloud:org-1:ws-7:cloud-sess-7");
    expect(result).toMatchObject({
      status: "completed",
      usedBackendCommand: true,
      sessionId: "cloud-sess-7",
    });
  });

  it("returns structured anti-clobber conflict, supports forceOverwrite retry, and unfences on cancel", async () => {
    mocks.invoke.mockRejectedValue(new Error("unknown command sessions_handoff_device"));
    const client = makeMachineClient(vi.fn(async () => ({ sessionId: "m-sess-2", tabId: "m-tab-2" })));

    mocks.listTransferTargets.mockReturnValue([
      {
        id: "machine:box-2",
        kind: "machine",
        name: "Dev Box",
        routeLabel: "Tailscale",
        available: true,
        existingProject: { name: "terminalx-app", projectId: "p-2" },
        destination: {
          kind: "machine",
          machineId: "box-2",
          machineName: "Dev Box",
          targetProjectId: "p-2",
          client,
        },
      },
    ]);

    const conflictPayload: AntiClobberConflict = {
      code: "anti_clobber_conflict",
      targetPath: "/srv/terminalx-app",
      expectedFingerprint: "aaa111",
      actualFingerprint: "bbb222ccc333",
      conflictingPaths: ["src/app.ts", "README.md"],
      reason: "Target working tree has 2 uncommitted files.",
    };

    mocks.transferProject.mockRejectedValueOnce(new Error(JSON.stringify(conflictPayload)));

    const first = await continueSessionOnDevice({
      source: LOCAL_SOURCE,
      target: "machine:box-2",
    });

    expect(first).toEqual({
      status: "conflict",
      targetToken: "machine:box-2",
      targetLabel: "Dev Box",
      conflict: conflictPayload,
      fencedSourceTabId: "tab-1",
    });
    expect(isSourceTabFenced("tab-1")).toBe(true);

    // If user cancels, source tab is unfenced.
    cancelCrossDeviceHandoffConflict("tab-1");
    expect(isSourceTabFenced("tab-1")).toBe(false);

    // If user confirms overwrite with expectedTargetFingerprint, transfer retries cleanly.
    mocks.transferProject.mockResolvedValueOnce({
      projectName: "terminalx-app",
      worktreePath: "/srv/terminalx-app",
      branch: "feat/handoff",
      hasUncommitted: true,
      destinationKind: "machine",
      machineProject: { projectId: "p-2", name: "terminalx-app", path: "/srv/terminalx-app" },
      conversationCarried: true,
    });

    const retried = await continueSessionOnDevice({
      source: LOCAL_SOURCE,
      target: "machine:box-2",
      forceOverwrite: true,
      expectedTargetFingerprint: conflictPayload.actualFingerprint,
    });

    expect(mocks.transferProject).toHaveBeenLastCalledWith(
      expect.objectContaining({
        destination: expect.objectContaining({
          forceOverwrite: true,
          expectedTargetFingerprint: "bbb222ccc333",
        }),
      }),
    );
    expect(retried).toMatchObject({ status: "completed", sessionId: "m-sess-2" });
  });

  it("unfences source tab when handoff fails with an unexpected error", async () => {
    mocks.invoke.mockRejectedValueOnce(new Error("unknown command sessions_handoff_device"));
    mocks.listTransferTargets.mockReturnValue([]);

    await expect(
      continueSessionOnDevice({
        source: LOCAL_SOURCE,
        target: "machine:missing",
      }),
    ).rejects.toThrow(/not connected/);

    expect(isSourceTabFenced("tab-1")).toBe(false);
  });

  it("redacts sensitive credentials from continuation prompts and aborts if source stop fails", async () => {
    const { scrubHandoffPromptText } = await import("./crossDeviceHandoff");
    const fakeBearer = ["tok", "test", "abcdef1234567890"].join("_");
    const fakeBasic = ["YTpi"].join("");
    const fakeOpenAi = ["sk", "proj", "a".repeat(28)].join("-");
    const fakeGh = ["ghp", "b".repeat(36)].join("_");
    const fakeGhFine = ["github", "pat", "c".repeat(24)].join("_");
    const fakeLinear = ["lin", "api", "d".repeat(24)].join("_");
    const fakeAws = ["aws", "secret", "xyz987654321"].join("_");
    const fakeJsonSecret = ["pw", "secret", "value999"].join("_");
    const sample = [
      `Authorization: Bearer ${fakeBearer}`,
      `Authorization: Basic ${fakeBasic}`,
      `OPENAI_API_KEY=${fakeOpenAi}`,
      `AWS_SECRET_ACCESS_KEY=${fakeAws}`,
      `GH_TOKEN=${fakeGh}`,
      `FINE_PAT=${fakeGhFine}`,
      `LINEAR=${fakeLinear}`,
      `{"api_key": "${fakeJsonSecret}", "password": "${fakeJsonSecret}", "access_token": "${fakeJsonSecret}", "safe": "ok"}`,
      `{\\"password\\": \\"${fakeJsonSecret}\\"}`,
      "Safe line: keep this context.",
    ].join("\n");
    const scrubbed = scrubHandoffPromptText(sample);
    expect(scrubbed).not.toContain(fakeBearer);
    expect(scrubbed).not.toContain(fakeBasic);
    expect(scrubbed).not.toContain(fakeOpenAi);
    expect(scrubbed).not.toContain(fakeAws);
    expect(scrubbed).not.toContain(fakeGh);
    expect(scrubbed).not.toContain(fakeGhFine);
    expect(scrubbed).not.toContain(fakeLinear);
    expect(scrubbed).not.toContain(fakeJsonSecret);
    expect(scrubbed).toContain('"safe": "ok"');
    expect(scrubbed).toContain("[REDACTED]");
    expect(scrubbed).toContain("Safe line: keep this context.");

    mocks.invoke.mockRejectedValueOnce(new Error("unknown command sessions_handoff_fence"));
    mocks.agentStop.mockRejectedValueOnce(new Error("source runtime unreachable"));
    await expect(
      continueSessionOnDevice({
        source: LOCAL_SOURCE,
        target: "machine:studio-1",
      }),
    ).rejects.toThrow(/source runtime unreachable/);
    expect(isSourceTabFenced("tab-1")).toBe(false);
  });

  it("preserves the first handoff fence when a concurrent second handoff is rejected", async () => {
    mocks.listTransferTargets.mockReturnValue([]);
    mocks.invoke.mockRejectedValue(new Error("unknown command sessions_handoff_fence"));
    let releaseFirstStop: () => void = () => {};
    mocks.agentStop.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseFirstStop = resolve;
        }),
    );
    const firstPromise = continueSessionOnDevice({
      source: LOCAL_SOURCE,
      target: "machine:missing",
    });
    await Promise.resolve();
    expect(isSourceTabFenced("tab-1")).toBe(true);

    await expect(
      continueSessionOnDevice({
        source: LOCAL_SOURCE,
        target: "machine:missing",
      }),
    ).rejects.toThrow(/already in progress/);
    // Rejecting the concurrent caller must NOT unfence the active first handoff.
    expect(isSourceTabFenced("tab-1")).toBe(true);

    releaseFirstStop();
    await expect(firstPromise).rejects.toThrow(/not connected/);
    expect(isSourceTabFenced("tab-1")).toBe(false);
  });
});
