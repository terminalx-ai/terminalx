import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  fetchFleetPlacementPreview: vi.fn(),
  continueSessionOnDevice: vi.fn(),
  cancelCrossDeviceHandoffConflict: vi.fn(),
  unlockSourceChat: vi.fn(),
  useModels: vi.fn(),
  useSessionStore: vi.fn(),
}));

vi.mock("@/lib/fleetPlacement", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/fleetPlacement")>();
  return {
    ...actual,
    fetchFleetPlacementPreview: mocks.fetchFleetPlacementPreview,
  };
});

vi.mock("@/lib/crossDeviceHandoff", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/crossDeviceHandoff")>();
  return {
    ...actual,
    continueSessionOnDevice: mocks.continueSessionOnDevice,
    cancelCrossDeviceHandoffConflict: mocks.cancelCrossDeviceHandoffConflict,
    unlockSourceChat: mocks.unlockSourceChat,
  };
});

vi.mock("@/lib/models", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/models")>();
  return {
    ...actual,
    useModels: mocks.useModels,
  };
});

vi.mock("@/lib/sessions", () => ({
  useSessionStore: mocks.useSessionStore,
}));

import { ContinueOnDeviceDialog, type HandoffModelSelection } from "./ContinueOnDeviceDialog";
import type { HandoffSource } from "@/lib/crossDeviceHandoff";
import type { FleetPlacementPreview } from "@/lib/fleetPlacement";

const GIB = 1024 * 1024 * 1024;

const SOURCE: HandoffSource = {
  kind: "local",
  path: "/repo/worktrees/feature",
  projectName: "terminalx-app",
  title: "Continue feature",
  branch: "feat/fleet",
  sessionId: "session-1",
  tabId: "tab-1",
  currentAgent: "codex",
  currentModel: "gpt-6",
  currentEffort: "high",
  permissionMode: "default",
};

const PREVIEW: FleetPlacementPreview = {
  recommendedTarget: "machine:studio",
  recommendedHostId: "studio",
  explanation: "Selected Studio Mac (LAN · 15% CPU · 48 GB RAM free)",
  computedAtMs: Date.now(),
  candidates: [
    {
      hostId: "studio",
      targetToken: "machine:studio",
      kind: "machine",
      label: "Studio Mac",
      online: true,
      route: "lan",
      cores: 16,
      cpuUsage: 0.15,
      memTotalBytes: 64 * GIB,
      memAvailableBytes: 48 * GIB,
      activeTurns: 0,
      availableAgents: ["codex", "claude"],
      score: 640.5,
      eligible: true,
      explanation: "LAN · 15% CPU · 48 GB RAM free",
    },
    {
      hostId: "cloud:org1:ws1",
      targetToken: "cloud:org1:ws1",
      kind: "cloud-vm",
      label: "Build VM",
      online: true,
      route: "relay",
      cores: 8,
      cpuUsage: 0.3,
      memTotalBytes: 32 * GIB,
      memAvailableBytes: 16 * GIB,
      activeTurns: 1,
      availableAgents: ["codex", "claude"],
      score: 80.1,
      eligible: true,
      explanation: "Relay · 30% CPU · 16 GB RAM free",
    },
    {
      hostId: "offline-box",
      targetToken: "machine:offline-box",
      kind: "ssh",
      label: "Lab Linux",
      online: false,
      route: "ssh-tunnel",
      activeTurns: 0,
      availableAgents: [],
      eligible: false,
      rejectionReason: "offline",
      explanation: "Offline",
    },
  ],
};

beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  mocks.fetchFleetPlacementPreview.mockReset();
  mocks.continueSessionOnDevice.mockReset();
  mocks.cancelCrossDeviceHandoffConflict.mockReset();
  mocks.unlockSourceChat.mockReset();
  mocks.fetchFleetPlacementPreview.mockResolvedValue(PREVIEW);
  mocks.useModels.mockReturnValue([
    { id: "gpt-6", harness: "codex", label: "GPT-6", efforts: ["low", "high"], defaultEffort: "high", isDefault: true },
    { id: "claude-opus-4-6", harness: "claude", label: "Opus 4.6", efforts: ["medium", "high"], defaultEffort: "high", isDefault: true },
  ]);
  mocks.useSessionStore.mockReturnValue({
    harnesses: [
      { id: "codex", name: "Codex", available: true },
      { id: "claude", name: "Claude Code", available: true },
    ],
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("ContinueOnDeviceDialog", () => {
  it("renders Auto best-device recommendation, live CPU/RAM/route badges, and executes 1-click handoff", async () => {
    const onClose = vi.fn();
    const onCompleted = vi.fn();
    mocks.continueSessionOnDevice.mockImplementationOnce(async (opts) => {
      opts.onProgress?.({ phase: "transferring", message: "Transferring 42%…", percent: 42 });
      return {
        status: "completed",
        targetToken: "machine:studio",
        targetLabel: "Studio Mac",
        destinationKind: "machine",
        sessionId: "remote-s1",
        tabId: "remote-t1",
        projectName: "terminalx-app",
        worktreePath: "/srv/terminalx-app",
        branch: "feat/fleet",
        agent: "claude",
        model: "claude-opus-4-6",
        effort: "high",
        fencedSourceTabId: "tab-1",
        usedBackendCommand: false,
        conversationCarried: true,
      };
    });

    render(<ContinueOnDeviceDialog open source={SOURCE} onClose={onClose} onCompleted={onCompleted} />);

    expect(await screen.findByText(/Selected Studio Mac/)).toBeTruthy();
    expect(screen.getByText("LAN")).toBeTruthy();
    expect(screen.getByText("Relay")).toBeTruthy();
    expect(screen.getByText("SSH Tunnel")).toBeTruthy();
    expect(within(screen.getByTestId("handoff-target-machine:studio")).getByText(/15% CPU · 48 GB RAM free/)).toBeTruthy();
    expect((screen.getByTestId("handoff-target-machine:offline-box") as HTMLButtonElement).disabled).toBe(true);

    // Switch context to Full and override model using built-in fallback picker
    fireEvent.click(screen.getByTestId("handoff-context-full"));
    fireEvent.click(screen.getByTestId("handoff-model-override"));
    fireEvent.change(screen.getByTestId("handoff-select-agent"), { target: { value: "claude" } });

    await waitFor(() =>
      expect(mocks.fetchFleetPlacementPreview).toHaveBeenCalledWith(
        expect.objectContaining({ requiredAgent: "claude" }),
      ),
    );

    fireEvent.click(screen.getByTestId("handoff-submit"));

    await waitFor(() => expect(mocks.continueSessionOnDevice).toHaveBeenCalledOnce());
    expect(mocks.continueSessionOnDevice).toHaveBeenCalledWith(
      expect.objectContaining({
        source: SOURCE,
        target: "auto",
        targetAgent: "claude",
        targetModel: "claude-opus-4-6",
        targetEffort: "high",
        contextMode: "full",
      }),
    );
    expect(onCompleted).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("says in plain words what it does", async () => {
    render(<ContinueOnDeviceDialog open onClose={() => {}} source={SOURCE} />);
    const dialog = await screen.findByTestId("continue-on-device-dialog");
    expect(dialog.textContent).toContain("This chat goes on there, with your files and changes. Here it is locked, so that two copies do not work at once.");
    expect(dialog.textContent).not.toMatch(/fences|scrubbed|\bscore\b/i);
  });

  it("supports pluggable renderModelSelector prop", async () => {
    const captured: HandoffModelSelection[] = [];
    render(
      <ContinueOnDeviceDialog
        open
        source={SOURCE}
        onClose={vi.fn()}
        renderModelSelector={({ value, onChange }) => {
          captured.push(value);
          return (
            <button
              type="button"
              data-testid="injected-model-picker"
              onClick={() => onChange({ agent: "claude", model: "claude-sonnet-4-6", effort: "medium" })}
            >
              Pick custom model
            </button>
          );
        }}
      />,
    );

    expect(await screen.findByTestId("injected-model-picker")).toBeTruthy();
    expect(screen.queryByTestId("handoff-builtin-model-selector")).toBeNull();
    fireEvent.click(screen.getByTestId("injected-model-picker"));
    await waitFor(() =>
      expect(captured.at(-1)).toEqual({
        agent: "claude",
        model: "claude-sonnet-4-6",
        effort: "medium",
      }),
    );
  });

  it("shows anti-clobber conflict panel, supports cancel (unfencing) and overwrite retry", async () => {
    const onClose = vi.fn();
    mocks.continueSessionOnDevice
      .mockResolvedValueOnce({
        status: "conflict",
        targetToken: "cloud:org1:ws1",
        targetLabel: "Build VM",
        fencedSourceTabId: "tab-1",
        conflict: {
          code: "anti_clobber_conflict",
          targetPath: "/workspace/terminalx-app",
          expectedFingerprint: "1111aaaa",
          actualFingerprint: "deadbeef12345678cafe",
          conflictingPaths: ["src/index.ts", "package.json"],
          reason: "Target workspace has uncommitted modifications.",
        },
      })
      .mockResolvedValueOnce({
        status: "completed",
        targetToken: "cloud:org1:ws1",
        targetLabel: "Build VM",
        destinationKind: "cloud",
        sessionId: "cloud-s2",
        tabId: "cloud-t2",
        projectName: "terminalx-app",
        worktreePath: "/workspace/terminalx-app",
        branch: "feat/fleet",
        agent: "codex",
        model: "gpt-6",
        effort: "high",
        fencedSourceTabId: "tab-1",
        usedBackendCommand: false,
        conversationCarried: true,
      });

    render(<ContinueOnDeviceDialog open source={SOURCE} onClose={onClose} />);
    await screen.findByText(/Selected Studio Mac/);

    fireEvent.click(screen.getByTestId("handoff-target-cloud:org1:ws1"));
    fireEvent.click(screen.getByTestId("handoff-submit"));

    expect(await screen.findByTestId("handoff-conflict-panel")).toBeTruthy();
    expect(screen.getByText("src/index.ts")).toBeTruthy();
    expect(screen.getByText("package.json")).toBeTruthy();
    expect(screen.getByTestId("handoff-conflict-fingerprint").getAttribute("title")).toBe(
      "deadbeef12345678cafe",
    );

    // Confirm overwrite retries with forceOverwrite + expectedTargetFingerprint
    fireEvent.click(screen.getByTestId("handoff-conflict-overwrite"));

    await waitFor(() => expect(mocks.continueSessionOnDevice).toHaveBeenCalledTimes(2));
    expect(mocks.continueSessionOnDevice).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        target: "cloud:org1:ws1",
        forceOverwrite: true,
        expectedTargetFingerprint: "deadbeef12345678cafe",
      }),
    );
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("unfences source tab when cancelling from the conflict confirmation panel", async () => {
    mocks.continueSessionOnDevice.mockResolvedValueOnce({
      status: "conflict",
      targetToken: "machine:studio",
      targetLabel: "Studio Mac",
      fencedSourceTabId: "tab-1",
      conflict: {
        code: "anti_clobber_conflict",
        targetPath: "/srv/terminalx-app",
        actualFingerprint: "abc123",
        conflictingPaths: ["README.md"],
        reason: "Dirty file on Studio Mac.",
      },
    });

    render(<ContinueOnDeviceDialog open source={SOURCE} onClose={vi.fn()} />);
    await screen.findByText(/Selected Studio Mac/);

    fireEvent.click(screen.getByTestId("handoff-submit"));
    expect(await screen.findByTestId("handoff-conflict-panel")).toBeTruthy();

    fireEvent.click(screen.getByTestId("handoff-conflict-cancel"));
    expect(mocks.cancelCrossDeviceHandoffConflict).toHaveBeenCalledWith("tab-1", "session-1");
    expect(screen.queryByTestId("handoff-conflict-panel")).toBeNull();
  });

  it("lets the person unlock a chat an earlier move left locked, and says when that did not work", async () => {
    mocks.continueSessionOnDevice.mockRejectedValueOnce(Object.assign(new Error("This chat was already moved to another device."), { lockedBy: "fence-7" }));
    mocks.unlockSourceChat.mockRejectedValueOnce(new Error("This chat could not be unlocked, because its computer did not answer. Try again.")).mockResolvedValueOnce(undefined);
    const onClose = vi.fn();
    render(<ContinueOnDeviceDialog open source={SOURCE} onClose={onClose} />);
    await screen.findByText(/Selected Studio Mac/);
    fireEvent.click(screen.getByTestId("handoff-submit"));
    expect((await screen.findByRole("alert")).textContent).toContain("already moved");

    fireEvent.click(screen.getByRole("button", { name: "Unlock this chat" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("could not be unlocked"));
    fireEvent.click(screen.getByRole("button", { name: "Unlock this chat" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(mocks.unlockSourceChat).toHaveBeenLastCalledWith(SOURCE, "fence-7");
  });

  it("offers no unlocking after another failure", async () => {
    mocks.continueSessionOnDevice.mockRejectedValueOnce(new Error("codex is not signed in."));
    render(<ContinueOnDeviceDialog open source={SOURCE} onClose={vi.fn()} />);
    await screen.findByText(/Selected Studio Mac/);
    fireEvent.click(screen.getByTestId("handoff-submit"));
    await screen.findByRole("alert");
    expect(screen.queryByRole("button", { name: "Unlock this chat" })).toBeNull();
  });
});
