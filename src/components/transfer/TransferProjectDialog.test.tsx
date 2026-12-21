import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceRpcClient } from "@terminalx/portable/workspace";
import type {
  AntiClobberConflict,
  TransferOutcome,
  TransferProgress,
  TransferProjectOptions,
  TransferSource,
  TransferTarget,
} from "@/lib/projectTransfer";

const mocks = vi.hoisted(() => ({
  listTransferTargets: vi.fn<(exclude?: TransferSource | null) => TransferTarget[]>(),
  transferProject: vi.fn<(opts: TransferProjectOptions) => Promise<TransferOutcome>>(),
  openDialog: vi.fn<() => Promise<string | string[] | null>>(),
  openSettingRow: vi.fn<(id: string) => void>(),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: mocks.openDialog,
}));

vi.mock("@/lib/projectTransfer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/projectTransfer")>();
  return {
    ...actual,
    listTransferTargets: mocks.listTransferTargets,
    transferProject: mocks.transferProject,
  };
});

vi.mock("@/lib/settingsLinks", () => ({
  openSettingRow: mocks.openSettingRow,
}));

vi.mock("@/lib/machineConnections", () => ({
  useMachineConnections: () => ({
    ready: true,
    machines: [],
    states: {},
    connections: {},
    attachErrors: {},
    error: null,
  }),
  getMachineConnections: () => ({
    ready: true,
    machines: [],
    states: {},
    connections: {},
    attachErrors: {},
    error: null,
  }),
}));

vi.mock("@/lib/cloudCatalog", () => ({
  useCloudCatalog: () => ({ orgs: {} }),
}));

vi.mock("@/components/machines/OpenSshHostDialog", () => ({
  OpenSshHostDialog: ({ open, onOpenChange }: { open: boolean; onOpenChange: (next: boolean) => void }) =>
    open ? (
      <div data-testid="mock-ssh-dialog">
        <button type="button" onClick={() => onOpenChange(false)}>
          Close SSH
        </button>
      </div>
    ) : null,
}));

const { TransferProjectDialog } = await import("./TransferProjectDialog");
const {
  TransferProjectDialogHost,
  openTransferDialog,
  resetTransferDialogForTests,
} = await import("./transferDialogStore");

const fakeClient = {} as WorkspaceRpcClient;

const LOCAL_SOURCE: TransferSource = {
  kind: "local",
  path: "/Users/dev/code/my-app",
  projectName: "my-app",
  branch: "feat/transfer",
};

const REMOTE_SESSION_SOURCE: TransferSource = {
  kind: "machine",
  machineId: "m-ubuntu",
  machineName: "Ubuntu-resolute",
  projectId: "proj-1",
  projectName: "cloud-demo",
  sessionId: "sess-42",
  tabId: "tab-1",
  branch: "main",
  client: fakeClient,
};

function sampleTargets(): TransferTarget[] {
  return [
    {
      id: "local",
      kind: "local",
      name: "This Mac",
      routeLabel: "Local",
      available: true,
      destination: { kind: "local" },
    },
    {
      id: "machine:m-ssh",
      kind: "machine",
      name: "Ubuntu-resolute",
      routeLabel: "SSH tunnel",
      available: true,
      existingProject: {
        name: "cloud-demo",
        path: "/home/dev/projects/cloud-demo",
        projectId: "p-existing",
      },
      destination: {
        kind: "machine",
        machineId: "m-ssh",
        machineName: "Ubuntu-resolute",
        client: fakeClient,
      },
    },
    {
      id: "cloud:org-1:ws-1",
      kind: "cloud",
      name: "bott.dev · sandbox",
      routeLabel: "Cloud workspace",
      provider: "bott.dev",
      available: true,
      destination: {
        kind: "cloud",
        orgId: "org-1",
        workspaceId: "ws-1",
        workspaceName: "bott.dev · sandbox",
        client: fakeClient,
      },
    },
    {
      id: "machine:m-old",
      kind: "machine",
      name: "legacy-box",
      routeLabel: "Tailscale",
      available: false,
      reason: "Update terminalx-serve on this machine to enable transfers",
      destination: null,
    },
  ];
}

beforeEach(() => {
  mocks.listTransferTargets.mockReset();
  mocks.transferProject.mockReset();
  mocks.openDialog.mockReset();
  mocks.openSettingRow.mockReset();
  resetTransferDialogForTests();
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

describe("TransferProjectDialog", () => {
  it("renders unified destination list (This Mac, SSH machine, Cloud workspace) and dims unavailable targets", () => {
    mocks.listTransferTargets.mockReturnValue(sampleTargets());
    render(<TransferProjectDialog source={REMOTE_SESSION_SOURCE} onClose={vi.fn()} />);

    const dialog = screen.getByTestId("transfer-project-dialog");
    expect(within(dialog).getByText("Transfer to another machine")).toBeTruthy();
    expect(within(dialog).getByTestId("transfer-source-pill").textContent).toContain("Ubuntu-resolute");
    expect(within(dialog).getByTestId("transfer-source-pill").textContent).toContain("cloud-demo");
    expect(within(dialog).getByTestId("transfer-source-branch").textContent).toBe("main");

    const list = within(dialog).getByTestId("transfer-target-list");
    expect(within(list).getByTestId("transfer-target-local").textContent).toContain("This Mac");
    expect(within(list).getByTestId("transfer-target-machine:m-ssh").textContent).toContain("SSH tunnel");
    expect(within(list).getByTestId("transfer-target-machine:m-ssh").textContent).toContain("Matching repo");
    expect(within(list).getByTestId("transfer-target-cloud:org-1:ws-1").textContent).toContain("bott.dev · sandbox");

    const unavailable = within(list).getByTestId("transfer-target-machine:m-old") as HTMLButtonElement;
    expect(unavailable.disabled).toBe(true);
    expect(unavailable.textContent).toContain("Update terminalx-serve on this machine to enable transfers");
  });

  it("streams live progress updates and handles cancellation cleanly via AbortController", async () => {
    mocks.listTransferTargets.mockReturnValue(sampleTargets());
    let capturedSignal: AbortSignal | undefined;
    let emitProgress: ((progress: TransferProgress) => void) | undefined;
    let rejectTransfer: ((error: unknown) => void) | undefined;

    mocks.transferProject.mockImplementation(async (opts) => {
      capturedSignal = opts.signal;
      emitProgress = opts.onProgress;
      return new Promise<TransferOutcome>((_resolve, reject) => {
        rejectTransfer = reject;
        opts.signal?.addEventListener("abort", () => {
          reject(new DOMException("Transfer aborted", "AbortError"));
        });
      });
    });

    const onClose = vi.fn();
    render(<TransferProjectDialog source={LOCAL_SOURCE} onClose={onClose} />);

    // Select the SSH machine target.
    fireEvent.click(screen.getByTestId("transfer-target-machine:m-ssh"));
    fireEvent.click(screen.getByRole("button", { name: "Transfer project" }));

    expect(mocks.transferProject).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("transfer-progress").textContent).toContain("Packing workspace…");

    act(() => {
      emitProgress?.({
        phase: "streaming",
        message: "Transferring 1.4 MB / 2.1 MB (67%)…",
        transferredBytes: 1_468_006,
        totalBytes: 2_202_009,
        percent: 67,
      });
    });
    expect(screen.getByTestId("transfer-progress").textContent).toContain("Transferring 1.4 MB / 2.1 MB (67%)…");
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("67");

    act(() => {
      emitProgress?.({
        phase: "applying",
        message: "Applying worktree & registering project…",
        percent: 90,
      });
    });
    expect(screen.getByTestId("transfer-progress").textContent).toContain("Applying worktree & registering project…");

    // Cancel aborts the AbortController and settles cleanly without an error card.
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(capturedSignal?.aborted).toBe(true);
    expect(rejectTransfer).toBeDefined();
    await waitFor(() => expect(screen.getByTestId("transfer-cancelled")).toBeTruthy());
    expect(screen.queryByTestId("transfer-error")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("shows Carry conversation context toggle only when invoked from a session and passes includeConversation", async () => {
    mocks.listTransferTargets.mockReturnValue(sampleTargets());
    mocks.transferProject.mockResolvedValue({
      projectName: "cloud-demo",
      worktreePath: "/Users/dev/code/cloud-demo",
      branch: "main",
      hasUncommitted: true,
      destinationKind: "local",
      localProjectPath: "/Users/dev/code/cloud-demo",
      conversationCarried: true,
    });

    // Project-only source: no conversation toggle.
    const { rerender } = render(<TransferProjectDialog source={LOCAL_SOURCE} onClose={vi.fn()} />);
    expect(screen.queryByTestId("transfer-carry-conversation")).toBeNull();

    // Session source: toggle appears and is checked by default.
    rerender(<TransferProjectDialog source={REMOTE_SESSION_SOURCE} onClose={vi.fn()} />);
    const toggle = within(screen.getByTestId("transfer-carry-conversation")).getByRole("checkbox") as HTMLInputElement;
    expect(toggle.checked).toBe(true);

    // Pick a custom local folder via Change… button.
    mocks.openDialog.mockResolvedValueOnce("/Users/dev/work");
    fireEvent.click(screen.getByRole("button", { name: /Change…/ }));
    await waitFor(() => expect(screen.getByTestId("transfer-local-folder").textContent).toBe("~/work/cloud-demo"));

    fireEvent.click(screen.getByRole("button", { name: "Transfer project" }));
    await waitFor(() => expect(mocks.transferProject).toHaveBeenCalledTimes(1));
    expect(mocks.transferProject).toHaveBeenCalledWith(
      expect.objectContaining({
        source: REMOTE_SESSION_SOURCE,
        includeConversation: true,
        destination: expect.objectContaining({
          kind: "local",
          destinationParent: "/Users/dev/work",
        }),
      }),
    );
    expect(await screen.findByTestId("transfer-success")).toBeTruthy();
    expect(screen.getByTestId("transfer-success").textContent).toContain("Transferred cloud-demo to This Mac");
  });

  it("handles >50 MB and transfer errors gracefully with Try again", async () => {
    mocks.listTransferTargets.mockReturnValue(sampleTargets());
    mocks.transferProject
      .mockRejectedValueOnce(
        new Error("Unpushed changes exceed the 50 MB transfer limit. Push your branch first, then transfer again."),
      )
      .mockResolvedValueOnce({
        projectName: "my-app",
        worktreePath: "/home/dev/projects/my-app",
        branch: "feat/transfer",
        hasUncommitted: false,
        destinationKind: "machine",
        conversationCarried: false,
      });

    render(<TransferProjectDialog source={LOCAL_SOURCE} onClose={vi.fn()} />);
    fireEvent.click(screen.getByTestId("transfer-target-machine:m-ssh"));
    fireEvent.click(screen.getByRole("button", { name: "Transfer project" }));

    const alert = await screen.findByTestId("transfer-error");
    expect(alert.textContent).toContain("Unpushed changes exceed the 50 MB transfer limit.");

    const retry = screen.getByRole("button", { name: "Try again" });
    fireEvent.click(retry);

    await waitFor(() => expect(mocks.transferProject).toHaveBeenCalledTimes(2));
    expect(await screen.findByTestId("transfer-success")).toBeTruthy();
    expect(screen.getByTestId("transfer-success").textContent).toContain("Transferred my-app to Ubuntu-resolute");
  });

  it("shows empty state with SSH connect and Machine settings shortcuts when no targets are connected", () => {
    mocks.listTransferTargets.mockReturnValue([]);
    const onClose = vi.fn();
    render(<TransferProjectDialog source={LOCAL_SOURCE} onClose={onClose} />);

    expect(screen.getByTestId("transfer-empty-state")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Connect SSH host/ }));
    expect(screen.getByTestId("mock-ssh-dialog")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Close SSH" }));
    fireEvent.click(screen.getByRole("button", { name: /Machine settings/ }));
    expect(mocks.openSettingRow).toHaveBeenCalledWith("machines.yours");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("opens from anywhere via openTransferDialog + TransferProjectDialogHost", async () => {
    mocks.listTransferTargets.mockReturnValue(sampleTargets());
    render(<TransferProjectDialogHost />);
    expect(screen.queryByTestId("transfer-project-dialog")).toBeNull();

    act(() => {
      openTransferDialog(LOCAL_SOURCE);
    });

    expect(await screen.findByTestId("transfer-project-dialog")).toBeTruthy();
  });

  it("supports Create new worktree for matching remote repos, custom destination folder for new remote repos, and scrollable list for >5 targets", async () => {
    const manyTargets: TransferTarget[] = [
      ...sampleTargets(),
      {
        id: "machine:m-fresh",
        kind: "machine",
        name: "gpu-worker-1",
        routeLabel: "Tailscale",
        available: true,
        destination: {
          kind: "machine",
          machineId: "m-fresh",
          machineName: "gpu-worker-1",
          client: fakeClient,
        },
      },
      {
        id: "machine:m-extra-1",
        kind: "machine",
        name: "build-node-2",
        routeLabel: "Direct",
        available: true,
        destination: {
          kind: "machine",
          machineId: "m-extra-1",
          machineName: "build-node-2",
          client: fakeClient,
        },
      },
      {
        id: "machine:m-extra-2",
        kind: "machine",
        name: "build-node-3",
        routeLabel: "SSH tunnel",
        available: true,
        destination: {
          kind: "machine",
          machineId: "m-extra-2",
          machineName: "build-node-3",
          client: fakeClient,
        },
      },
    ];
    mocks.listTransferTargets.mockReturnValue(manyTargets);
    mocks.transferProject.mockResolvedValue({
      projectName: "my-app",
      worktreePath: "/srv/code/my-app",
      branch: "feat/transfer",
      hasUncommitted: false,
      destinationKind: "machine",
      conversationCarried: false,
    });

    render(<TransferProjectDialog source={LOCAL_SOURCE} onClose={vi.fn()} />);

    const list = screen.getByTestId("transfer-target-list");
    expect(list.className).toContain("overflow-y-auto");
    expect(within(list).getAllByRole("radio")).toHaveLength(7);

    // Matching remote target shows Create new worktree toggle.
    fireEvent.click(screen.getByTestId("transfer-target-machine:m-ssh"));
    const worktreeToggle = screen.getByRole("checkbox", { name: /Create new worktree/ }) as HTMLInputElement;
    expect(worktreeToggle.checked).toBe(true);

    // Fresh remote target without existing project shows Destination folder input.
    fireEvent.click(screen.getByTestId("transfer-target-machine:m-fresh"));
    const folderInput = screen.getByLabelText("Destination folder") as HTMLInputElement;
    expect(folderInput.value).toBe("~/projects");
    fireEvent.change(folderInput, { target: { value: "/srv/code" } });

    fireEvent.click(screen.getByRole("button", { name: "Transfer project" }));
    await waitFor(() => expect(mocks.transferProject).toHaveBeenCalledTimes(1));
    expect(mocks.transferProject).toHaveBeenCalledWith(
      expect.objectContaining({
        destination: expect.objectContaining({
          kind: "machine",
          machineId: "m-fresh",
          destinationParent: "/srv/code",
          createWorktree: false,
        }),
      }),
    );
  });

  it("displays Include Claude/Codex transcripts & checkpoints checkbox and toggles transfer inclusion", async () => {
    mocks.listTransferTargets.mockReturnValue(sampleTargets());
    mocks.transferProject.mockResolvedValue({
      projectName: "my-app",
      worktreePath: "/home/dev/projects/my-app",
      branch: "feat/transfer",
      hasUncommitted: false,
      destinationKind: "machine",
      conversationCarried: false,
      sessionArtifacts: {
        version: 1,
        entries: [
          {
            kind: "claudeTranscript",
            relativePath: "transcripts/session-1.jsonl",
            entryDigest: "a".repeat(64),
            byteLen: 1024,
            scrubbedSecretCount: 1,
          },
        ],
      },
    });

    render(<TransferProjectDialog source={LOCAL_SOURCE} onClose={vi.fn()} />);

    const artifactsSection = screen.getByTestId("transfer-include-session-artifacts");
    expect(artifactsSection.textContent).toContain("Include Claude/Codex transcripts & checkpoints");
    const checkbox = within(artifactsSection).getByRole("checkbox") as HTMLInputElement;
    expect(checkbox.checked).toBe(true);

    // Uncheck transcripts & checkpoints before transferring
    fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(false);

    fireEvent.click(screen.getByTestId("transfer-target-machine:m-ssh"));
    fireEvent.click(screen.getByRole("button", { name: "Transfer project" }));

    await waitFor(() => expect(mocks.transferProject).toHaveBeenCalledTimes(1));
    expect(mocks.transferProject).toHaveBeenCalledWith(
      expect.objectContaining({
        includeConversation: false,
        includeSessionArtifacts: false,
      }),
    );
    expect(await screen.findByTestId("transfer-success")).toBeTruthy();
    expect(screen.getByTestId("transfer-success").textContent).toContain(
      "Bundled 1 transcript & checkpoint artifact.",
    );
  });

  it("keeps Carry conversation context opt-out completely decoupled from Include transcripts & checkpoints", async () => {
    mocks.listTransferTargets.mockReturnValue(sampleTargets());
    mocks.transferProject.mockResolvedValue({
      projectName: "cloud-demo",
      worktreePath: "/Users/dev/code/cloud-demo",
      branch: "main",
      hasUncommitted: false,
      destinationKind: "local",
      localProjectPath: "/Users/dev/code/cloud-demo",
      conversationCarried: false,
    });

    render(<TransferProjectDialog source={REMOTE_SESSION_SOURCE} onClose={vi.fn()} />);

    const convToggle = within(screen.getByTestId("transfer-carry-conversation")).getByRole("checkbox") as HTMLInputElement;
    const artifactsToggle = within(screen.getByTestId("transfer-include-session-artifacts")).getByRole("checkbox") as HTMLInputElement;
    expect(convToggle.checked).toBe(true);
    expect(artifactsToggle.checked).toBe(true);

    // Uncheck Carry conversation context while leaving transcripts & checkpoints checked.
    fireEvent.click(convToggle);
    expect(convToggle.checked).toBe(false);
    expect(artifactsToggle.checked).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Transfer project" }));
    await waitFor(() => expect(mocks.transferProject).toHaveBeenCalledTimes(1));
    expect(mocks.transferProject).toHaveBeenCalledWith(
      expect.objectContaining({
        includeConversation: false,
        includeSessionArtifacts: true,
      }),
    );
  });

  it("renders Tree-Fingerprint Anti-Clobber Conflict guard with short fingerprints, dirty file list, and safe Abort Transfer", async () => {
    mocks.listTransferTargets.mockReturnValue(sampleTargets());
    const conflict: AntiClobberConflict = {
      code: "anti_clobber_conflict",
      targetPath: "/home/dev/projects/cloud-demo",
      expectedFingerprint: "a91f3c0011223344556677889900aabbccddeeff11223344556677889900c04a",
      actualFingerprint: "7b2e880011223344556677889900aabbccddeeff1122334455667788990091df",
      conflictingPaths: [
        "src/policy/sessionScope.ts",
        "src/runtime/mcpRouter.ts",
        ".env.local",
      ],
      reason: "Target checkout has uncommitted edits that do not match the expected working-tree fingerprint.",
    };
    const rpcErr = Object.assign(new Error(conflict.reason), {
      code: "anti_clobber_conflict",
      data: conflict,
    });
    mocks.transferProject.mockRejectedValueOnce(rpcErr);

    const onClose = vi.fn();
    render(<TransferProjectDialog source={LOCAL_SOURCE} onClose={onClose} />);
    fireEvent.click(screen.getByTestId("transfer-target-machine:m-ssh"));
    fireEvent.click(screen.getByRole("button", { name: "Transfer project" }));

    const guard = await screen.findByTestId("transfer-conflict-guard");
    expect(screen.getByText("Working Tree Fingerprint Mismatch")).toBeTruthy();
    expect(within(guard).getByTestId("conflict-source-fingerprint").textContent).toBe("a91f3c…c04a");
    expect(within(guard).getByTestId("conflict-target-fingerprint").textContent).toBe("7b2e88…91df");

    const dirtyList = within(guard).getByTestId("conflict-dirty-paths");
    expect(dirtyList.textContent).toContain("Conflicting files on target host (3)");
    expect(dirtyList.textContent).toContain("src/policy/sessionScope.ts");
    expect(dirtyList.textContent).toContain("src/runtime/mcpRouter.ts");
    expect(dirtyList.textContent).toContain(".env.local");

    // Force overwrite confirmation drawer is hidden until explicitly triggered
    expect(screen.queryByTestId("transfer-force-confirm-box")).toBeNull();

    // Safe default: Abort Transfer leaves target untouched and returns safe cancelled notice
    fireEvent.click(screen.getByTestId("transfer-abort"));
    const cancelled = await screen.findByTestId("transfer-cancelled");
    expect(cancelled.textContent).toContain("Transfer aborted safely. Target host files remain untouched.");
    expect(mocks.transferProject).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("requires explicit confirmation before Force Overwrite retry with forceOverwrite: true", async () => {
    mocks.listTransferTargets.mockReturnValue(sampleTargets());
    const conflict: AntiClobberConflict = {
      code: "anti_clobber_conflict",
      targetPath: "/home/dev/projects/cloud-demo",
      expectedFingerprint: null,
      actualFingerprint: "7b2e880011223344556677889900aabbccddeeff1122334455667788990091df",
      conflictingPaths: ["src/policy/sessionScope.ts"],
      reason: "Target checkout is dirty.",
    };
    mocks.transferProject
      .mockRejectedValueOnce(conflict)
      .mockResolvedValueOnce({
        projectName: "my-app",
        worktreePath: "/home/dev/projects/cloud-demo",
        branch: "feat/transfer",
        hasUncommitted: true,
        destinationKind: "machine",
        conversationCarried: false,
      });

    render(<TransferProjectDialog source={LOCAL_SOURCE} onClose={vi.fn()} />);
    fireEvent.click(screen.getByTestId("transfer-target-machine:m-ssh"));
    fireEvent.click(screen.getByRole("button", { name: "Transfer project" }));

    const guard = await screen.findByTestId("transfer-conflict-guard");
    expect(within(guard).getByTestId("conflict-source-fingerprint").textContent).toBe("Clean tree expected");

    // Open explicit confirmation drawer
    fireEvent.click(screen.getByTestId("transfer-force-trigger"));
    expect(screen.getByTestId("transfer-force-confirm-box")).toBeTruthy();

    const confirmBtn = screen.getByTestId("transfer-confirm-force") as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);

    // Tick acknowledgement checkbox to unlock Confirm Force Overwrite
    fireEvent.click(screen.getByTestId("transfer-force-ack"));
    expect(confirmBtn.disabled).toBe(false);

    fireEvent.click(confirmBtn);

    await waitFor(() => expect(mocks.transferProject).toHaveBeenCalledTimes(2));
    expect(mocks.transferProject).toHaveBeenLastCalledWith(
      expect.objectContaining({
        destination: expect.objectContaining({
          kind: "machine",
          machineId: "m-ssh",
          forceOverwrite: true,
          expectedTargetFingerprint: conflict.actualFingerprint,
        }),
      }),
    );
    expect(await screen.findByTestId("transfer-success")).toBeTruthy();
  });

  it("handles a refreshed stale-fingerprint AntiClobberConflict during Force Overwrite cleanly", async () => {
    mocks.listTransferTargets.mockReturnValue(sampleTargets());
    const initialConflict: AntiClobberConflict = {
      code: "anti_clobber_conflict",
      targetPath: "/Users/dev/code/cloud-demo",
      expectedFingerprint: null,
      actualFingerprint: "1111110011223344556677889900aabbccddeeff11223344556677889900aaaa",
      conflictingPaths: ["src/a.ts"],
      reason: "Target checkout is dirty.",
    };
    const refreshedConflict: AntiClobberConflict = {
      code: "anti_clobber_conflict",
      targetPath: "/Users/dev/code/cloud-demo",
      expectedFingerprint: initialConflict.actualFingerprint,
      actualFingerprint: "2222220011223344556677889900aabbccddeeff11223344556677889900bbbb",
      conflictingPaths: ["src/a.ts", "src/new-dirty.ts"],
      reason: "Target checkout changed after conflict inspection.",
    };
    const serializedRefreshedIpcErr = JSON.stringify({
      code: "anti_clobber_conflict",
      message: refreshedConflict.reason,
      data: refreshedConflict,
    });

    mocks.transferProject
      .mockRejectedValueOnce(initialConflict)
      .mockRejectedValueOnce(serializedRefreshedIpcErr)
      .mockResolvedValueOnce({
        projectName: "cloud-demo",
        worktreePath: "/Users/dev/code/cloud-demo",
        branch: "main",
        hasUncommitted: true,
        destinationKind: "local",
        localProjectPath: "/Users/dev/code/cloud-demo",
        conversationCarried: false,
      });

    render(<TransferProjectDialog source={REMOTE_SESSION_SOURCE} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Transfer project" }));

    // Initial conflict appears with fingerprint #1.
    let guard = await screen.findByTestId("transfer-conflict-guard");
    expect(within(guard).getByTestId("conflict-target-fingerprint").textContent).toBe("111111…aaaa");
    expect(screen.queryByTestId("transfer-conflict-stale-notice")).toBeNull();

    // Confirm Force Overwrite with fingerprint #1 -> target changed -> server rejects with refreshed conflict #2.
    fireEvent.click(screen.getByTestId("transfer-force-trigger"));
    fireEvent.click(screen.getByTestId("transfer-force-ack"));
    fireEvent.click(screen.getByTestId("transfer-confirm-force"));

    await waitFor(() => expect(mocks.transferProject).toHaveBeenCalledTimes(2));
    expect(mocks.transferProject).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        destination: expect.objectContaining({
          forceOverwrite: true,
          expectedTargetFingerprint: initialConflict.actualFingerprint,
        }),
      }),
    );

    // Refreshed conflict appears with stale-fingerprint notice, updated fingerprint #2, new dirty file, and reset confirmation drawer.
    guard = await screen.findByTestId("transfer-conflict-guard");
    expect(within(guard).getByTestId("transfer-conflict-stale-notice")).toBeTruthy();
    expect(within(guard).getByTestId("conflict-target-fingerprint").textContent).toBe("222222…bbbb");
    expect(within(guard).getByTestId("conflict-dirty-paths").textContent).toContain("src/new-dirty.ts");
    expect(screen.queryByTestId("transfer-force-confirm-box")).toBeNull();

    // User re-confirms with refreshed fingerprint #2 -> succeeds.
    fireEvent.click(screen.getByTestId("transfer-force-trigger"));
    fireEvent.click(screen.getByTestId("transfer-force-ack"));
    fireEvent.click(screen.getByTestId("transfer-confirm-force"));

    await waitFor(() => expect(mocks.transferProject).toHaveBeenCalledTimes(3));
    expect(mocks.transferProject).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        destination: expect.objectContaining({
          forceOverwrite: true,
          expectedTargetFingerprint: refreshedConflict.actualFingerprint,
        }),
      }),
    );
    expect(await screen.findByTestId("transfer-success")).toBeTruthy();
  });
});
