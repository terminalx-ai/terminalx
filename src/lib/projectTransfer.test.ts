import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ContinuationContext } from "@terminalx/portable/continuation";
import type {
  MachineProject,
  TransferPackResult,
  WorkspaceRpcClient,
} from "@terminalx/portable/workspace";
import { WorkspaceRpcClient as WorktreeWorkspaceRpcClient } from "../../packages/portable/src/workspace";

const mocks = vi.hoisted(() => ({
  api: {
    transferPackLocal: vi.fn(),
    transferReadLocalChunk: vi.fn(),
    transferBeginApplyLocal: vi.fn(),
    transferWriteLocalChunk: vi.fn(),
    transferCommitApplyLocal: vi.fn(),
    transferCancelLocal: vi.fn(),
    listProjects: vi.fn(),
  },
  agent: {
    prepareContinuation: vi.fn(),
  },
  sessions: {
    addProject: vi.fn(),
    getSessionStore: vi.fn(),
    openCloudWorkspace: vi.fn(),
    startCloudSessionIn: vi.fn(),
    startMachineSessionIn: vi.fn(),
    startSessionIn: vi.fn(),
  },
  machineConnections: {
    getMachineConnections: vi.fn(),
    refreshPairedMachines: vi.fn(),
  },
  machineCatalog: {
    getMachineCatalog: vi.fn(),
  },
  cloudCatalog: {
    getCloudCatalog: vi.fn(),
    findCloudWorkspace: vi.fn(),
  },
  cloudConnections: {
    connectedCloudClient: vi.fn(),
    cloudConnectionInfo: vi.fn(),
  },
  cloudProviders: {
    cloudProviderLabel: vi.fn(),
  },
  drafts: {
    setDraft: vi.fn(),
  },
  machineNewSession: {
    openMachineDraft: vi.fn(),
  },
}));

vi.mock("@/lib/api", () => ({
  api: mocks.api,
  agent: mocks.agent,
}));

vi.mock("@/lib/sessions", () => mocks.sessions);
vi.mock("@/lib/machineConnections", () => mocks.machineConnections);
vi.mock("@/lib/machineCatalog", () => mocks.machineCatalog);
vi.mock("@/lib/cloudCatalog", () => mocks.cloudCatalog);
vi.mock("@/lib/cloudConnections", () => mocks.cloudConnections);
vi.mock("@/lib/cloudProviders", () => mocks.cloudProviders);
vi.mock("@/lib/drafts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/drafts")>();
  return { ...actual, setDraft: mocks.drafts.setDraft };
});
vi.mock("@/components/session/MachineNewSession", () => mocks.machineNewSession);
vi.mock("@/lib/platform", () => ({ ThisComputer: "This Mac" }));

import {
  formatTransferredContinuationPrompt,
  isAntiClobberConflict,
  listTransferTargets,
  parseAntiClobberConflict,
  transferProject,
  type AntiClobberConflict,
  type FingerprintedTransferPackResult,
  type TransferProgress,
  type WorkingTreeFingerprint,
} from "./projectTransfer";

function makePack(overrides: Partial<TransferPackResult> = {}): TransferPackResult {
  return {
    transferId: "tx-100",
    kind: "gitBundle",
    projectName: "demo-app",
    branch: "feat/demo",
    tip: "1111aaaa",
    snapshot: "2222bbbb",
    remoteUrl: "https://github.com/acme/demo-app.git",
    hasUncommitted: true,
    totalBytes: 10,
    sha256: "abc123def456",
    chunkSize: 4,
    ...overrides,
  };
}

function makeFakeRemoteClient(options: {
  capabilities?: string[];
  connected?: boolean;
  pack?: FingerprintedTransferPackResult;
  payload?: string;
  project?: MachineProject;
  worktreePath?: string;
  continuation?: ContinuationContext;
  failCommit?: Error;
  failWrite?: Error;
  failContinuation?: Error;
} = {}) {
  const payload = options.payload ?? "0123456789";
  const pack = options.pack ?? makePack({ totalBytes: payload.length });
  const capabilities = options.capabilities ?? ["session/1", "machine/1", "machine/8", "transfer/1"];
  const receivedChunks: { offset: number; dataB64: string }[] = [];
  const project: MachineProject = options.project ?? {
    projectId: "proj-remote-1",
    name: pack.projectName,
    path: `/home/dev/projects/${pack.projectName}`,
    kind: pack.kind === "gitBundle" ? "git" : "folder",
    defaultBranch: "main",
    archived: false,
  };

  const client = {
    connection: options.connected === false
      ? { state: "reconnecting" as const, attempt: 1, reason: "offline", retryInMs: 500 }
      : {
          state: "connected" as const,
          runtimeGeneration: 1,
          runtimeVersion: "0.2.52",
          capabilities,
          authority: "manage" as const,
        },
    hasCapability: vi.fn((cap: string) => options.connected !== false && capabilities.includes(cap)),
    transferPack: vi.fn(async () => pack),
    transferReadChunk: vi.fn(async (_transferId: string, offset: number, length = pack.chunkSize) => {
      const slice = payload.slice(offset, offset + length);
      return {
        dataB64: btoa(slice),
        offset,
        eof: offset + slice.length >= payload.length,
      };
    }),
    transferBeginApply: vi.fn(async () => ({ accepted: true })),
    transferWriteChunk: vi.fn(async (_transferId: string, offset: number, dataB64: string) => {
      if (options.failWrite) throw options.failWrite;
      receivedChunks.push({ offset, dataB64 });
      return { receivedBytes: offset + atob(dataB64).length };
    }),
    transferCommitApply: vi.fn(async (_transferId: string, createWorktree?: boolean) => {
      if (options.failCommit) throw options.failCommit;
      return {
        project,
        worktreePath: options.worktreePath ?? (createWorktree ? `${project.path}/.worktrees/tx` : project.path),
        branch: pack.branch,
      };
    }),
    transferCancel: vi.fn(async () => ({ ok: true })),
    prepareContinuation: vi.fn(async () => {
      if (options.failContinuation) throw options.failContinuation;
      return options.continuation ?? {
        sessionId: "s-remote",
        tabId: "t-remote",
        title: "Refactor auth",
        provider: "claude",
        providerSessionId: "prov-1",
        cwd: "/home/dev/projects/demo-app",
        sourceActive: false,
        transcriptPath: null,
        fullUnavailableReason: null,
        lastPrompt: "Finish auth tests",
        lastUpdate: "Updated middleware and added unit tests.",
        partialCapture: "User: Finish auth tests\nAssistant: Updated middleware.",
      };
    }),
    receivedChunks,
  };

  return client as unknown as WorkspaceRpcClient & typeof client;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.api.listProjects.mockResolvedValue({ projects: [], lastSelected: null });
  mocks.api.transferCancelLocal.mockResolvedValue({ ok: true });
  mocks.sessions.addProject.mockResolvedValue({ path: "/Users/dev/code/demo-app", name: "demo-app" });
  mocks.sessions.getSessionStore.mockReturnValue({ projects: [] });
  mocks.machineConnections.getMachineConnections.mockReturnValue({
    ready: true,
    machines: [],
    states: {},
    connections: {},
    attachErrors: {},
    error: null,
  });
  mocks.machineConnections.refreshPairedMachines.mockResolvedValue(undefined);
  mocks.machineCatalog.getMachineCatalog.mockReturnValue({ machines: {} });
  mocks.cloudCatalog.getCloudCatalog.mockReturnValue({
    owner: "dev@example.com",
    revision: "1",
    loaded: true,
    orgs: {},
    createMemory: {},
    notices: [],
  });
  mocks.cloudCatalog.findCloudWorkspace.mockReturnValue(null);
  mocks.cloudConnections.connectedCloudClient.mockReturnValue(null);
  mocks.cloudConnections.cloudConnectionInfo.mockReturnValue({
    state: "idle",
    capabilities: null,
    authority: null,
    refs: 0,
    waking: false,
    woke: false,
    reattaching: false,
    connects: 0,
  });
  mocks.cloudProviders.cloudProviderLabel.mockImplementation((id: string) => id);
});

describe("transferProject", () => {
  it("streams Local -> Machine across multiple chunks, refreshes catalog, opens NewSessionView, and cleans up source", async () => {
    const payload = "abcdefghij"; // 10 bytes, chunkSize=4 -> 3 chunks (4, 4, 2)
    const pack = makePack({ totalBytes: payload.length, chunkSize: 4 });
    mocks.api.transferPackLocal.mockResolvedValue(pack);
    mocks.api.transferReadLocalChunk.mockImplementation(async (_id: string, offset: number, length = 4) => {
      const slice = payload.slice(offset, offset + length);
      return { dataB64: btoa(slice), offset, eof: offset + slice.length >= payload.length };
    });

    const machineClient = makeFakeRemoteClient({ pack });
    const progress: TransferProgress[] = [];

    const outcome = await transferProject({
      source: { kind: "local", path: "/Users/dev/code/demo-app", projectName: "demo-app" },
      destination: {
        kind: "machine",
        machineId: "m-ubuntu",
        machineName: "Ubuntu-resolute",
        destinationParent: "/home/dev/projects",
        createWorktree: true,
        client: machineClient,
      },
      onProgress: (p) => progress.push(p),
    });

    expect(mocks.api.transferPackLocal).toHaveBeenCalledWith("/Users/dev/code/demo-app");
    expect(machineClient.transferBeginApply).toHaveBeenCalledWith({
      transferId: "tx-100",
      kind: "gitBundle",
      projectName: "demo-app",
      destinationParent: "/home/dev/projects",
      branch: "feat/demo",
      tip: "1111aaaa",
      snapshot: "2222bbbb",
      remoteUrl: "https://github.com/acme/demo-app.git",
      totalBytes: 10,
      sha256: "abc123def456",
    });
    expect(machineClient.transferWriteChunk).toHaveBeenCalledTimes(3);
    expect(machineClient.receivedChunks.map((c) => atob(c.dataB64)).join("")).toBe(payload);
    expect(machineClient.transferCommitApply).toHaveBeenCalledWith("tx-100", true);
    expect(mocks.machineConnections.refreshPairedMachines).toHaveBeenCalledTimes(1);
    expect(mocks.sessions.startMachineSessionIn).toHaveBeenCalledWith("m-ubuntu", "proj-remote-1", { useWorktree: false });
    expect(mocks.api.transferCancelLocal).toHaveBeenCalledWith("tx-100");
    // Destination committed successfully, so cancel must NOT be called on destination.
    expect(machineClient.transferCancel).not.toHaveBeenCalled();

    expect(outcome).toEqual({
      projectName: "demo-app",
      worktreePath: "/home/dev/projects/demo-app/.worktrees/tx",
      branch: "feat/demo",
      hasUncommitted: true,
      destinationKind: "machine",
      machineProject: expect.objectContaining({ projectId: "proj-remote-1", name: "demo-app" }),
      conversationCarried: false,
    });
    expect(progress.map((p) => p.phase)).toEqual(["packing", "streaming", "streaming", "streaming", "streaming", "applying", "handoff", "done"]);
    expect(progress.filter((p) => p.phase === "streaming").map((p) => p.percent)).toEqual([0, 40, 80, 100]);
  });

  it("streams Machine -> Local, registers local project, and opens local NewSessionView", async () => {
    const machineClient = makeFakeRemoteClient({ payload: "hello-from-vm", pack: makePack({ totalBytes: 13, chunkSize: 6 }) });
    const received: string[] = [];
    mocks.api.transferBeginApplyLocal.mockResolvedValue({ accepted: true });
    mocks.api.transferWriteLocalChunk.mockImplementation(async (_id: string, offset: number, dataB64: string) => {
      const text = atob(dataB64);
      received.push(text);
      return { receivedBytes: offset + text.length };
    });
    mocks.api.transferCommitApplyLocal.mockResolvedValue({
      projectPath: "/Users/dev/code/demo-app",
      projectName: "demo-app",
      worktreePath: "/Users/dev/code/demo-app/.worktrees/feat-demo",
      branch: "feat/demo",
    });

    const outcome = await transferProject({
      source: {
        kind: "machine",
        machineId: "m-ubuntu",
        machineName: "Ubuntu-resolute",
        projectId: "proj-src",
        projectName: "demo-app",
        client: machineClient,
      },
      destination: {
        kind: "local",
        destinationParent: "/Users/dev/code",
        targetProjectPath: "/Users/dev/code/demo-app",
        createWorktree: true,
      },
    });

    expect(machineClient.transferPack).toHaveBeenCalledWith({ projectId: "proj-src" });
    expect(mocks.api.transferBeginApplyLocal).toHaveBeenCalledWith(expect.objectContaining({
      transferId: "tx-100",
      destinationParent: "/Users/dev/code",
      targetProjectPath: "/Users/dev/code/demo-app",
      totalBytes: 13,
    }));
    expect(received.join("")).toBe("hello-from-vm");
    expect(mocks.api.transferCommitApplyLocal).toHaveBeenCalledWith("tx-100", true);
    expect(mocks.sessions.addProject).toHaveBeenCalledWith("/Users/dev/code/demo-app");
    expect(mocks.sessions.startSessionIn).toHaveBeenCalledWith(
      "/Users/dev/code/demo-app",
      "/Users/dev/code/demo-app/.worktrees/feat-demo",
    );
    expect(machineClient.transferCancel).toHaveBeenCalledWith("tx-100");
    expect(mocks.api.transferCancelLocal).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({
      destinationKind: "local",
      localProjectPath: "/Users/dev/code/demo-app",
      worktreePath: "/Users/dev/code/demo-app/.worktrees/feat-demo",
      branch: "feat/demo",
    });
  });

  it("streams Machine -> Machine relayed through desktop", async () => {
    const sourceClient = makeFakeRemoteClient({ payload: "peer-to-peer", pack: makePack({ totalBytes: 12, chunkSize: 5 }) });
    const destClient = makeFakeRemoteClient({
      project: { projectId: "proj-dest", name: "demo-app", path: "/srv/demo-app", kind: "git", defaultBranch: "main", archived: false },
    });

    const outcome = await transferProject({
      source: {
        kind: "machine",
        machineId: "m-a",
        machineName: "Mac-Studio",
        projectId: "proj-a",
        projectName: "demo-app",
        client: sourceClient,
      },
      destination: {
        kind: "machine",
        machineId: "m-b",
        machineName: "Linux-GPU",
        targetProjectId: "proj-dest",
        createWorktree: true,
        client: destClient,
      },
    });

    expect(destClient.transferBeginApply).toHaveBeenCalledWith(expect.objectContaining({
      targetProjectId: "proj-dest",
      totalBytes: 12,
    }));
    expect(destClient.receivedChunks.map((c) => atob(c.dataB64)).join("")).toBe("peer-to-peer");
    expect(mocks.sessions.startMachineSessionIn).toHaveBeenCalledWith("m-b", "proj-dest", { useWorktree: false });
    expect(sourceClient.transferCancel).toHaveBeenCalledWith("tx-100");
    expect(destClient.transferCancel).not.toHaveBeenCalled();
    expect(outcome.destinationKind).toBe("machine");
  });

  it("streams Cloud (dynamic adapter) -> Local folderArchive cleanly", async () => {
    const cloudClient = makeFakeRemoteClient({
      payload: "tar-gz-bytes",
      pack: makePack({ kind: "folderArchive", branch: null, tip: null, snapshot: null, remoteUrl: null, totalBytes: 12, chunkSize: 12 }),
    });
    mocks.api.transferBeginApplyLocal.mockResolvedValue({ accepted: true });
    mocks.api.transferWriteLocalChunk.mockResolvedValue({ receivedBytes: 12 });
    mocks.api.transferCommitApplyLocal.mockResolvedValue({
      projectPath: "/Users/dev/code/sandbox-app",
      projectName: "sandbox-app",
      worktreePath: "/Users/dev/code/sandbox-app",
      branch: null,
    });

    const outcome = await transferProject({
      source: {
        kind: "cloud",
        orgId: "org-1",
        workspaceId: "ws-bott-1",
        workspaceName: "bott-dev-box",
        projectName: "sandbox-app",
        sessionId: "s-cloud",
        client: cloudClient,
      },
      destination: { kind: "local", destinationParent: "/Users/dev/code" },
    });

    expect(cloudClient.transferPack).toHaveBeenCalledWith({ sessionId: "s-cloud" });
    expect(mocks.api.transferBeginApplyLocal).toHaveBeenCalledWith(expect.objectContaining({
      kind: "folderArchive",
      branch: null,
      tip: null,
    }));
    expect(outcome).toMatchObject({
      projectName: "sandbox-app",
      destinationKind: "local",
      localProjectPath: "/Users/dev/code/sandbox-app",
      branch: null,
    });
  });

  it("streams Local -> Cloud and opens cloud project or workspace", async () => {
    const payload = "cloud-upload";
    mocks.api.transferPackLocal.mockResolvedValue(makePack({ totalBytes: payload.length, chunkSize: 12 }));
    mocks.api.transferReadLocalChunk.mockResolvedValue({ dataB64: btoa(payload), offset: 0, eof: true });
    const cloudClient = makeFakeRemoteClient();

    // Case 1: Cloud workspace has a linked repository -> opens startCloudSessionIn
    mocks.cloudCatalog.findCloudWorkspace.mockReturnValue({
      workspace: {
        id: "ws-1",
        orgId: "org-1",
        name: "agent37-box",
        provider: "agent37",
        state: "ready",
        repositories: [{ identity: "github.com/acme/demo-app", fullName: "acme/demo-app" }],
      },
      latestOperation: null,
    });

    const outcome = await transferProject({
      source: { kind: "local", path: "/Users/dev/code/demo-app", projectName: "demo-app" },
      destination: {
        kind: "cloud",
        orgId: "org-1",
        workspaceId: "ws-1",
        workspaceName: "agent37-box",
        client: cloudClient,
      },
    });

    expect(outcome.destinationKind).toBe("cloud");
    expect(mocks.sessions.startCloudSessionIn).toHaveBeenCalledWith("cloud:org-1:github.com/acme/demo-app");

    // Case 2: Cloud workspace without repo identity -> falls back to openCloudWorkspace
    mocks.sessions.startCloudSessionIn.mockClear();
    mocks.cloudCatalog.findCloudWorkspace.mockReturnValue(null);
    await transferProject({
      source: { kind: "local", path: "/Users/dev/code/demo-app", projectName: "demo-app" },
      destination: {
        kind: "cloud",
        orgId: "org-1",
        workspaceId: "ws-2",
        workspaceName: "bott-box",
        client: cloudClient,
      },
    });
    expect(mocks.sessions.openCloudWorkspace).toHaveBeenCalledWith("cloud:org-1:ws-2");
  });

  it("cancels cleanly via AbortSignal mid-stream and cleans up BOTH source and uncommitted destination", async () => {
    const controller = new AbortController();
    const payload = "0123456789ab"; // 12 bytes -> 3 chunks of 4
    mocks.api.transferPackLocal.mockResolvedValue(makePack({ totalBytes: payload.length, chunkSize: 4 }));
    let calls = 0;
    mocks.api.transferReadLocalChunk.mockImplementation(async (_id: string, offset: number, length = 4) => {
      calls++;
      if (calls === 2) controller.abort();
      const slice = payload.slice(offset, offset + length);
      return { dataB64: btoa(slice), offset, eof: false };
    });
    const destClient = makeFakeRemoteClient();

    await expect(
      transferProject({
        source: { kind: "local", path: "/Users/dev/code/demo-app", projectName: "demo-app" },
        destination: {
          kind: "machine",
          machineId: "m1",
          machineName: "Ubuntu",
          client: destClient,
        },
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError", message: "Transfer cancelled." });

    expect(destClient.transferCommitApply).not.toHaveBeenCalled();
    expect(mocks.api.transferCancelLocal).toHaveBeenCalledWith("tx-100");
    expect(destClient.transferCancel).toHaveBeenCalledWith("tx-100");
  });

  it("rolls back and cancels BOTH sides on destination commit error (e.g. SHA-256 mismatch)", async () => {
    const payload = "bad-checksum";
    mocks.api.transferPackLocal.mockResolvedValue(makePack({ totalBytes: payload.length, chunkSize: 12 }));
    mocks.api.transferReadLocalChunk.mockResolvedValue({ dataB64: btoa(payload), offset: 0, eof: true });
    const destClient = makeFakeRemoteClient({ failCommit: new Error("SHA-256 mismatch") });

    await expect(
      transferProject({
        source: { kind: "local", path: "/Users/dev/code/demo-app", projectName: "demo-app" },
        destination: {
          kind: "machine",
          machineId: "m1",
          machineName: "Ubuntu",
          client: destClient,
        },
      }),
    ).rejects.toThrow("SHA-256 mismatch");

    expect(mocks.api.transferCancelLocal).toHaveBeenCalledWith("tx-100");
    expect(destClient.transferCancel).toHaveBeenCalledWith("tx-100");
    expect(mocks.sessions.startMachineSessionIn).not.toHaveBeenCalled();
  });

  it("aborts immediately when signal is pre-aborted and cleans up on writeChunk or offset errors", async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const destClient = makeFakeRemoteClient();

    await expect(
      transferProject({
        source: { kind: "local", path: "/Users/dev/code/demo-app", projectName: "demo-app" },
        destination: { kind: "machine", machineId: "m1", machineName: "Ubuntu", client: destClient },
        signal: preAborted.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(mocks.api.transferPackLocal).not.toHaveBeenCalled();

    // Write failure rolls back both source and uncommitted destination
    mocks.api.transferPackLocal.mockResolvedValue(makePack({ totalBytes: 8, chunkSize: 4 }));
    mocks.api.transferReadLocalChunk.mockResolvedValue({ dataB64: btoa("abcd"), offset: 0, eof: false });
    const failingWriteClient = makeFakeRemoteClient({ failWrite: new Error("Disk full") });
    await expect(
      transferProject({
        source: { kind: "local", path: "/Users/dev/code/demo-app", projectName: "demo-app" },
        destination: { kind: "machine", machineId: "m1", machineName: "Ubuntu", client: failingWriteClient },
      }),
    ).rejects.toThrow("Disk full");
    expect(mocks.api.transferCancelLocal).toHaveBeenCalledWith("tx-100");
    expect(failingWriteClient.transferCancel).toHaveBeenCalledWith("tx-100");

    // Chunk offset mismatch aborts and cleans up both sides
    mocks.api.transferCancelLocal.mockClear();
    mocks.api.transferReadLocalChunk.mockResolvedValue({ dataB64: btoa("abcd"), offset: 99, eof: false });
    const offsetClient = makeFakeRemoteClient();
    await expect(
      transferProject({
        source: { kind: "local", path: "/Users/dev/code/demo-app", projectName: "demo-app" },
        destination: { kind: "machine", machineId: "m1", machineName: "Ubuntu", client: offsetClient },
      }),
    ).rejects.toThrow("Transfer chunk offset mismatch");
    expect(mocks.api.transferCancelLocal).toHaveBeenCalledWith("tx-100");
    expect(offsetClient.transferCancel).toHaveBeenCalledWith("tx-100");
  });

  it("carries conversation context on Local -> Machine and seeds machine draft before selecting project", async () => {
    mocks.api.transferPackLocal.mockResolvedValue(makePack({ totalBytes: 4, chunkSize: 4 }));
    mocks.api.transferReadLocalChunk.mockResolvedValue({ dataB64: btoa("abcd"), offset: 0, eof: true });
    mocks.agent.prepareContinuation.mockResolvedValue({
      sessionId: "s-local",
      tabId: "t-local",
      title: "Fix checkout bug",
      provider: "claude",
      providerSessionId: "p-1",
      cwd: "/Users/dev/code/demo-app",
      sourceActive: false,
      transcriptPath: null,
      fullUnavailableReason: null,
      lastPrompt: "Please fix tax calculation",
      lastUpdate: "Updated tax helper",
      partialCapture: "User: Please fix tax calculation\nAssistant: Updated tax helper",
    } satisfies ContinuationContext);
    const destClient = makeFakeRemoteClient();

    const outcome = await transferProject({
      source: {
        kind: "local",
        path: "/Users/dev/code/demo-app",
        projectName: "demo-app",
        sessionId: "s-local",
        tabId: "t-local",
      },
      destination: {
        kind: "machine",
        machineId: "m1",
        machineName: "Ubuntu",
        client: destClient,
      },
      includeConversation: true,
    });

    expect(mocks.agent.prepareContinuation).toHaveBeenCalledWith("s-local", "t-local", true);
    expect(outcome.conversationCarried).toBe(true);
    expect(outcome.continuationPrompt).toContain(
      "This project and conversation were transferred from This Mac with unpushed commits and uncommitted changes. Continue where it left off.",
    );
    expect(outcome.continuationPrompt).toContain("Updated tax helper");
    expect(mocks.machineNewSession.openMachineDraft).toHaveBeenCalledWith("m1", {
      prompt: outcome.continuationPrompt,
    });
    expect(mocks.sessions.startMachineSessionIn).toHaveBeenCalledWith("m1", "proj-remote-1", { useWorktree: false });
  });

  it("uses a fresh worktree on machine handoff when there are no uncommitted changes", async () => {
    mocks.api.transferPackLocal.mockResolvedValue(makePack({ totalBytes: 4, chunkSize: 4, hasUncommitted: false }));
    mocks.api.transferReadLocalChunk.mockResolvedValue({ dataB64: btoa("abcd"), offset: 0, eof: true });
    const destClient = makeFakeRemoteClient();

    await transferProject({
      source: { kind: "local", path: "/Users/dev/code/demo-app", projectName: "demo-app" },
      destination: { kind: "machine", machineId: "m1", machineName: "Ubuntu", client: destClient },
    });

    expect(mocks.sessions.startMachineSessionIn).toHaveBeenCalledWith("m1", "proj-remote-1", { useWorktree: true });
  });

  it("carries conversation context on Machine -> Local and fails softly when prepareContinuation throws", async () => {
    const sourceClient = makeFakeRemoteClient({ payload: "abcd", pack: makePack({ totalBytes: 4, chunkSize: 4 }) });
    mocks.api.transferBeginApplyLocal.mockResolvedValue({ accepted: true });
    mocks.api.transferWriteLocalChunk.mockResolvedValue({ receivedBytes: 4 });
    mocks.api.transferCommitApplyLocal.mockResolvedValue({
      projectPath: "/Users/dev/code/demo-app",
      projectName: "demo-app",
      worktreePath: "/Users/dev/code/demo-app",
      branch: "feat/demo",
    });

    const carried = await transferProject({
      source: {
        kind: "machine",
        machineId: "m1",
        machineName: "Ubuntu-resolute",
        projectId: "proj-1",
        projectName: "demo-app",
        sessionId: "s-remote",
        tabId: "t-remote",
        client: sourceClient,
      },
      destination: { kind: "local" },
      includeConversation: true,
    });

    expect(sourceClient.prepareContinuation).toHaveBeenCalledWith("s-remote", "t-remote");
    expect(carried.conversationCarried).toBe(true);
    expect(carried.continuationPrompt).toContain(
      "This project and conversation were transferred from Ubuntu-resolute with unpushed commits and uncommitted changes.",
    );
    expect(mocks.drafts.setDraft).toHaveBeenCalledWith("transfer:/Users/dev/code/demo-app", carried.continuationPrompt);

    // Soft failure: prepareContinuation rejects, file transfer STILL succeeds!
    const failingSource = makeFakeRemoteClient({
      payload: "abcd",
      pack: makePack({ totalBytes: 4, chunkSize: 4 }),
      failContinuation: new Error("machine/8 is not available"),
    });
    const soft = await transferProject({
      source: {
        kind: "machine",
        machineId: "m2",
        machineName: "Old-VM",
        projectId: "proj-1",
        projectName: "demo-app",
        sessionId: "s-old",
        tabId: "t-old",
        client: failingSource,
      },
      destination: { kind: "local" },
      includeConversation: true,
    });
    expect(soft.conversationCarried).toBe(false);
    expect(soft.localProjectPath).toBe("/Users/dev/code/demo-app");
  });

  it("formats transferred continuation prompts cleanly with fallback hints", () => {
    const empty = formatTransferredContinuationPrompt(
      {
        sessionId: "s",
        tabId: "t",
        title: "Empty",
        provider: "claude",
        providerSessionId: null,
        cwd: "/",
        sourceActive: false,
        transcriptPath: null,
        fullUnavailableReason: null,
        lastPrompt: null,
        lastUpdate: null,
        partialCapture: null,
      },
      "This Mac",
    );
    expect(empty).toBeNull();

    const hintsOnly = formatTransferredContinuationPrompt(
      {
        sessionId: "s",
        tabId: "t",
        title: "API fix",
        provider: "codex",
        providerSessionId: null,
        cwd: "/",
        sourceActive: false,
        transcriptPath: null,
        fullUnavailableReason: null,
        lastPrompt: "Fix 500 error",
        lastUpdate: "Found null check bug",
        partialCapture: null,
      },
      "Studio",
      { hasUncommitted: false },
    );
    expect(hintsOnly).toContain("transferred from Studio with unpushed commits.");
    expect(hintsOnly).toContain("Last user prompt:\nFix 500 error");
    expect(hintsOnly).toContain("Last assistant update:\nFound null check bug");
  });
});

describe("listTransferTargets", () => {
  it("lists This Mac, paired machines (SSH/Tailscale/Direct/old/offline), and cloud/dynamic adapter workspaces while excluding source", () => {
    const sshClient = makeFakeRemoteClient({ capabilities: ["machine/1", "transfer/1"] });
    const oldTailscaleClient = makeFakeRemoteClient({ capabilities: ["machine/1", "fs/1"] });
    const bottClient = makeFakeRemoteClient({ capabilities: ["session/1", "transfer/1"] });

    mocks.sessions.getSessionStore.mockReturnValue({
      projects: [{ path: "/Users/dev/code/demo-app", name: "demo-app", archived: false }],
    });

    mocks.machineConnections.getMachineConnections.mockReturnValue({
      ready: true,
      machines: [
        {
          machineId: "m-ssh",
          name: "Ubuntu-resolute",
          os: { family: "linux", version: "24.04" },
          version: "0.2.52",
          publicKeyB64: "k1",
          directEndpoints: [],
          route: "thisNetwork",
          pairedAt: 1,
          lastSeenAt: 2,
          ssh: { target: "ubuntu@10.0.0.5", remotePort: 6768 },
        },
        {
          machineId: "m-old",
          name: "Mac-Mini",
          os: { family: "macos", version: "15" },
          version: "0.2.40",
          publicKeyB64: "k2",
          directEndpoints: [],
          route: "relayAndNearby",
          pairedAt: 1,
          lastSeenAt: 2,
        },
        {
          machineId: "m-off",
          name: "Offline-Box",
          os: { family: "linux", version: "22.04" },
          version: "0.2.52",
          publicKeyB64: "k3",
          directEndpoints: [],
          route: "thisNetwork",
          pairedAt: 1,
          lastSeenAt: 2,
        },
      ],
      states: {
        "m-ssh": { state: "direct", route: { kind: "lan", endpoint: "ws://127.0.0.1:41234/machine/1" }, since: 1, rttMs: 5 },
        "m-old": { state: "direct", route: { kind: "tailscale", endpoint: "ws://100.64.0.2:6768/machine/1" }, since: 1, rttMs: 12 },
        "m-off": { state: "offline", lastSeenAt: 1, retryInMs: 10000 },
      },
      connections: {
        "m-ssh": { client: sshClient },
        "m-old": { client: oldTailscaleClient },
      },
      attachErrors: {},
      error: null,
    });

    mocks.machineCatalog.getMachineCatalog.mockReturnValue({
      machines: {
        "m-ssh": {
          projects: [{ projectId: "proj-ubuntu-1", name: "demo-app", path: "/home/ubuntu/demo-app", kind: "git", defaultBranch: "main", archived: false }],
          sessions: [],
          unread: [],
          source: "live",
          syncedAt: 1,
        },
      },
    });

    mocks.cloudCatalog.getCloudCatalog.mockReturnValue({
      owner: "dev@example.com",
      revision: "1",
      loaded: true,
      orgs: {
        "org-1": {
          orgId: "org-1",
          workspaces: [
            {
              workspace: {
                id: "ws-bott",
                orgId: "org-1",
                name: "bott-workspace",
                provider: "bott.dev",
                state: "ready",
                accessMode: "private",
                createdAt: 1,
                updatedAt: 2,
                releaseDisposition: null,
                repositories: [{ identity: "github.com/acme/demo-app", fullName: "acme/demo-app" }],
              },
              latestOperation: null,
            },
            {
              workspace: {
                id: "ws-agent37",
                orgId: "org-1",
                name: "agent37-stopped",
                provider: "agent37",
                state: "suspended",
                accessMode: "private",
                createdAt: 1,
                updatedAt: 2,
                releaseDisposition: null,
              },
              latestOperation: null,
            },
          ],
          repositories: null,
          repositoriesAt: null,
          quota: null,
          fetchedAt: 1,
          source: "live",
          error: null,
          sessions: {},
        },
      },
      createMemory: {},
      notices: [],
    });

    mocks.cloudConnections.connectedCloudClient.mockImplementation((key: string) =>
      key === "cloud:org-1:ws-bott" ? bottClient : null,
    );
    mocks.cloudProviders.cloudProviderLabel.mockImplementation((id: string) =>
      id === "bott.dev" ? "bott.dev" : id === "agent37" ? "agent37" : id,
    );

    // From Local -> excludes This Mac, keeps SSH machine + bott.dev ready, old Tailscale + offline + stopped unavailable
    const fromLocal = listTransferTargets({ kind: "local", path: "/Users/dev/code/demo-app", projectName: "demo-app" });
    expect(fromLocal.map((t) => t.id)).toEqual([
      "machine:m-ssh",
      "cloud:org-1:ws-bott",
      "machine:m-old",
      "machine:m-off",
      "cloud:org-1:ws-agent37",
    ]);
    expect(fromLocal[0]).toMatchObject({
      kind: "machine",
      name: "Ubuntu-resolute",
      routeLabel: "SSH tunnel",
      available: true,
      existingProject: { name: "demo-app", projectId: "proj-ubuntu-1" },
      destination: { kind: "machine", machineId: "m-ssh", targetProjectId: "proj-ubuntu-1" },
    });
    expect(fromLocal[1]).toMatchObject({
      kind: "cloud",
      name: "bott-workspace",
      routeLabel: "bott.dev",
      provider: "bott.dev",
      available: true,
      existingProject: { name: "acme/demo-app" },
      destination: { kind: "cloud", orgId: "org-1", workspaceId: "ws-bott" },
    });
    expect(fromLocal[2]).toMatchObject({
      kind: "machine",
      routeLabel: "Tailscale",
      available: false,
      reason: "Update terminalx-serve on this machine to enable transfers",
      destination: null,
    });
    expect(fromLocal[3]).toMatchObject({
      kind: "machine",
      available: false,
      reason: "Offline",
      destination: null,
    });
    expect(fromLocal[4]).toMatchObject({
      kind: "cloud",
      routeLabel: "agent37",
      available: false,
      reason: "Stopped",
      destination: null,
    });

    // From SSH Machine -> includes This Mac first (with matching local project!), excludes m-ssh itself
    const fromMachine = listTransferTargets({
      kind: "machine",
      machineId: "m-ssh",
      machineName: "Ubuntu-resolute",
      projectName: "demo-app",
      client: sshClient,
    });
    expect(fromMachine[0]).toMatchObject({
      id: "local",
      kind: "local",
      name: "This Mac",
      routeLabel: "Local",
      available: true,
      existingProject: { name: "demo-app", path: "/Users/dev/code/demo-app" },
      destination: { kind: "local", targetProjectPath: "/Users/dev/code/demo-app" },
    });
    expect(fromMachine.some((t) => t.id === "machine:m-ssh")).toBe(false);
  });
});

describe("tree-fingerprinted transfer & anti-clobber guard", () => {
  it("forwards sourceTreeFingerprint, expectedTargetFingerprint, and forceOverwrite to beginApply", async () => {
    const fingerprint: WorkingTreeFingerprint = {
      headCommit: "1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa",
      branch: "feat/demo",
      dirty: true,
      trackedDirtyCount: 1,
      untrackedCount: 1,
      dirtyPaths: ["README.md", "notes.txt"],
      treeDigest: "a".repeat(64),
    };
    const pack: FingerprintedTransferPackResult = {
      ...makePack({ totalBytes: 4, chunkSize: 4 }),
      sourceTreeFingerprint: fingerprint,
    };
    mocks.api.transferPackLocal.mockResolvedValue(pack);
    mocks.api.transferReadLocalChunk.mockResolvedValue({ dataB64: btoa("abcd"), offset: 0, eof: true });
    const destClient = makeFakeRemoteClient({ pack });

    const outcome = await transferProject({
      source: { kind: "local", path: "/Users/dev/code/demo-app", projectName: "demo-app" },
      destination: {
        kind: "machine",
        machineId: "m-ssh",
        machineName: "Ubuntu-resolute",
        expectedTargetFingerprint: "b".repeat(64),
        forceOverwrite: false,
        client: destClient,
      },
    });

    expect(destClient.transferBeginApply).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceTreeFingerprint: fingerprint,
        expectedTargetFingerprint: "b".repeat(64),
        forceOverwrite: false,
      }),
    );
    expect(outcome.sourceTreeFingerprint).toEqual(fingerprint);
  });

  it("parses AntiClobberConflict payloads and cleans up both transfer sides on conflict", async () => {
    const conflict: AntiClobberConflict = {
      code: "anti_clobber_conflict",
      targetPath: "/home/dev/projects/demo-app",
      expectedFingerprint: "0".repeat(64),
      actualFingerprint: "f".repeat(64),
      conflictingPaths: ["src/main.rs", "wip.txt"],
      reason: "Target checkout has dirty changes whose working-tree fingerprint does not match expectedTargetFingerprint.",
    };
    expect(isAntiClobberConflict(conflict)).toBe(true);
    expect(isAntiClobberConflict({ code: "other" })).toBe(false);

    const rpcErr = Object.assign(new Error(conflict.reason), {
      code: "anti_clobber_conflict",
      data: conflict,
    });
    expect(parseAntiClobberConflict(rpcErr)).toEqual(conflict);

    mocks.api.transferPackLocal.mockResolvedValue(makePack({ totalBytes: 4, chunkSize: 4 }));
    mocks.api.transferReadLocalChunk.mockResolvedValue({ dataB64: btoa("abcd"), offset: 0, eof: true });
    const destClient = makeFakeRemoteClient({ failCommit: rpcErr });

    let caught: unknown;
    try {
      await transferProject({
        source: { kind: "local", path: "/Users/dev/code/demo-app", projectName: "demo-app" },
        destination: {
          kind: "machine",
          machineId: "m-ssh",
          machineName: "Ubuntu-resolute",
          expectedTargetFingerprint: "0".repeat(64),
          client: destClient,
        },
      });
    } catch (err) {
      caught = err;
    }

    expect(parseAntiClobberConflict(caught)).toEqual(conflict);
    expect(mocks.api.transferCancelLocal).toHaveBeenCalledWith("tx-100");
    expect(destClient.transferCancel).toHaveBeenCalledWith("tx-100");
  });

  it("parses structured AntiClobberConflict payloads serialized through local Tauri IPC strings", async () => {
    const conflict: AntiClobberConflict = {
      code: "anti_clobber_conflict",
      targetPath: "/Users/dev/code/demo-app",
      expectedFingerprint: "1".repeat(64),
      actualFingerprint: "2".repeat(64),
      conflictingPaths: ["src/index.ts"],
      reason: "Target checkout changed after conflict inspection.",
    };
    const serializedIpcError = JSON.stringify({
      code: "anti_clobber_conflict",
      message: conflict.reason,
      data: conflict,
    });

    expect(parseAntiClobberConflict(serializedIpcError)).toEqual(conflict);
    expect(parseAntiClobberConflict(new Error(serializedIpcError))).toEqual(conflict);

    const sourceClient = makeFakeRemoteClient({
      payload: "abcd",
      pack: makePack({ totalBytes: 4, chunkSize: 4 }),
    });
    mocks.api.transferBeginApplyLocal.mockResolvedValue({ accepted: true });
    mocks.api.transferWriteLocalChunk.mockResolvedValue({ receivedBytes: 4 });
    mocks.api.transferCommitApplyLocal.mockRejectedValueOnce(serializedIpcError);

    let caught: unknown;
    try {
      await transferProject({
        source: {
          kind: "machine",
          machineId: "m-ssh",
          machineName: "Ubuntu",
          projectId: "proj-1",
          projectName: "demo-app",
          client: sourceClient,
        },
        destination: {
          kind: "local",
          targetProjectPath: "/Users/dev/code/demo-app",
          expectedTargetFingerprint: "1".repeat(64),
          forceOverwrite: true,
        },
      });
    } catch (err) {
      caught = err;
    }

    expect(parseAntiClobberConflict(caught)).toEqual(conflict);
    expect(mocks.api.transferCancelLocal).toHaveBeenCalledWith("tx-100");
  });

  it("forwards all fingerprint, forceOverwrite, and sessionArtifact fields through WorkspaceRpcClient transport", async () => {
    const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
    const rpcClient = Object.create(WorktreeWorkspaceRpcClient.prototype) as WorktreeWorkspaceRpcClient;
    Object.defineProperty(rpcClient, "call", {
      value: vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
        sent.push({ method, params });
        return method === "transfer.beginApply" ? { accepted: true } : makePack();
      }),
    });

    const fingerprint: WorkingTreeFingerprint = {
      headCommit: "1".repeat(40),
      branch: "main",
      dirty: true,
      trackedDirtyCount: 1,
      untrackedCount: 0,
      dirtyPaths: ["src/app.ts"],
      treeDigest: "a".repeat(64),
    };
    const artifacts = {
      version: 1,
      sourceTreeFingerprint: fingerprint,
      entries: [
        {
          kind: "claudeTranscript" as const,
          relativePath: "claude-transcripts/s1.jsonl",
          entryDigest: "c".repeat(64),
          byteLen: 42,
          scrubbedSecretCount: 1,
        },
      ],
    };

    await rpcClient.transferPack({
      projectId: "proj-1",
      sessionId: "sess-1",
      includeSessionArtifacts: true,
    });
    await rpcClient.transferBeginApply({
      transferId: "tx-rpc-1",
      kind: "gitBundle",
      projectName: "demo-app",
      totalBytes: 10,
      sha256: "d".repeat(64),
      sourceTreeFingerprint: fingerprint,
      expectedTargetFingerprint: "b".repeat(64),
      forceOverwrite: true,
      includeSessionArtifacts: true,
      sessionArtifacts: artifacts,
      sessionArtifactsArchiveB64: "H4sIAAAAAAAA",
    });

    expect(sent[0]).toEqual({
      method: "transfer.pack",
      params: {
        projectId: "proj-1",
        sessionId: "sess-1",
        includeSessionArtifacts: true,
      },
    });
    expect(sent[1]).toEqual({
      method: "transfer.beginApply",
      params: {
        transferId: "tx-rpc-1",
        kind: "gitBundle",
        projectName: "demo-app",
        totalBytes: 10,
        sha256: "d".repeat(64),
        sourceTreeFingerprint: fingerprint,
        expectedTargetFingerprint: "b".repeat(64),
        forceOverwrite: true,
        includeSessionArtifacts: true,
        sessionArtifacts: artifacts,
        sessionArtifactsArchiveB64: "H4sIAAAAAAAA",
      },
    });
  });

  it("keeps includeSessionArtifacts decoupled from includeConversation during pack and apply", async () => {
    const artifacts = {
      version: 1,
      entries: [
        {
          kind: "claudeTranscript" as const,
          relativePath: "claude-transcripts/session.jsonl",
          entryDigest: "e".repeat(64),
          byteLen: 128,
          scrubbedSecretCount: 2,
        },
      ],
    };
    const sourceClient = makeFakeRemoteClient({
      payload: "abcd",
      pack: {
        ...makePack({ totalBytes: 4, chunkSize: 4 }),
        sessionArtifacts: artifacts,
        sessionArtifactsArchiveB64: "H4sIAAAAAAAA",
      },
    });
    const destClient = makeFakeRemoteClient();

    const outcome = await transferProject({
      source: {
        kind: "machine",
        machineId: "m-src",
        machineName: "SourceBox",
        projectId: "proj-src",
        projectName: "demo-app",
        sessionId: "sess-1",
        tabId: "tab-1",
        client: sourceClient,
      },
      destination: {
        kind: "machine",
        machineId: "m-dst",
        machineName: "DestBox",
        client: destClient,
      },
      includeConversation: false,
      includeSessionArtifacts: true,
    });

    // Conversation opt-out must be respected even when includeSessionArtifacts is true.
    expect(sourceClient.prepareContinuation).not.toHaveBeenCalled();
    expect(outcome.conversationCarried).toBe(false);
    // Session artifacts must be explicitly requested on pack and forwarded to beginApply.
    expect(sourceClient.transferPack).toHaveBeenCalledWith({
      projectId: "proj-src",
      sessionId: "sess-1",
      includeSessionArtifacts: true,
    });
    expect(destClient.transferBeginApply).toHaveBeenCalledWith(
      expect.objectContaining({
        includeSessionArtifacts: true,
        sessionArtifacts: artifacts,
        sessionArtifactsArchiveB64: "H4sIAAAAAAAA",
      }),
    );
    expect(outcome.sessionArtifacts).toEqual(artifacts);
  });
});
