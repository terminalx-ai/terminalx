import { listen } from "@tauri-apps/api/event";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GrokBuildAgentsSection } from "./GrokBuildAgentsSection";
import { api, type GrokBuildAgent, type GrokBuildProviderSummary, type GrokBuildRun } from "@/lib/api";

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

const CONNECTED_PROVIDER: GrokBuildProviderSummary = {
  id: "grok-build",
  displayName: "Grok Build",
  kind: "cloud-agent",
  availability: "available",
  canManage: true,
  connection: {
    state: "connected",
    connectedAt: 1000,
    lastValidatedAt: 1000,
    credentialFingerprint: "sha256:abcd1234",
    keyName: "Team key",
    keyOwner: "service-account",
  },
  credentialFields: [],
  platforms: [
    { id: "ubuntu", label: "Ubuntu", beta: false, branchSelection: true },
    { id: "windows", label: "Windows", beta: true, branchSelection: false },
    { id: "macos", label: "macOS", beta: true, branchSelection: false },
  ],
  capabilities: {
    followUp: true,
    cancel: true,
    archive: true,
    stream: true,
    artifacts: true,
    autoCreatePr: true,
    webDesktop: true,
  },
  webUrl: "https://cursor.com/agents",
};

const MACOS_AGENT: GrokBuildAgent = {
  id: "gbagent_mac1",
  providerAgentId: "bc-mac1",
  name: "End-to-end macOS tests",
  status: "finished",
  repository: "https://github.com/acme/terminalx",
  branch: null,
  platform: "macos",
  model: "composer-2",
  autoCreatePr: true,
  latestRunId: "run-1",
  pushedBranch: "cursor/e2e-macos",
  prUrl: "https://github.com/acme/terminalx/pull/42",
  webUrl: "https://cursor.com/agents/bc-mac1",
  launchedBy: "user_1",
  launchedByMe: true,
  canManage: true,
  createdAt: Date.now() - 60_000,
  updatedAt: Date.now() - 10_000,
  syncedAt: Date.now() - 10_000,
};

const FINISHED_RUN: GrokBuildRun = {
  id: "run-1",
  status: "finished",
  createdAt: Date.now() - 60_000,
  updatedAt: Date.now() - 10_000,
  durationMs: 42_000,
  result: "All 28 macOS end-to-end checks passed and video was recorded.",
  branches: [{ repository: "https://github.com/acme/terminalx", branch: "cursor/e2e-macos", prUrl: "https://github.com/acme/terminalx/pull/42" }],
};

describe("GrokBuildAgentsSection", () => {
  afterEach(() => {
    cleanup();
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(api, "grokBuildProvider").mockResolvedValue(CONNECTED_PROVIDER);
    vi.spyOn(api, "grokBuildListAgents").mockResolvedValue({ agents: [MACOS_AGENT], nextCursor: null });
    vi.spyOn(api, "cloudWorkspaceRepositories").mockResolvedValue({
      repositories: [{ cloneUrl: "https://github.com/acme/terminalx", fullName: "acme/terminalx", defaultBranch: "main" }],
    } as never);
    vi.spyOn(api, "grokBuildModels").mockResolvedValue({
      models: [{ id: "composer-2", displayName: "Composer 2", aliases: [] }],
    });
    vi.spyOn(api, "grokBuildGetAgent").mockResolvedValue({ agent: MACOS_AGENT, latestRun: FINISHED_RUN });
    vi.spyOn(api, "grokBuildListRuns").mockResolvedValue({ runs: [FINISHED_RUN], nextCursor: null });
    vi.spyOn(api, "grokBuildListArtifacts").mockResolvedValue({
      artifacts: [{ path: "e2e-recording.mp4", sizeBytes: 2_097_152, updatedAt: Date.now() }],
    });
  });

  it("lists launched agents, disables branch input for macOS/Windows, and launches a new agent", async () => {
    const launchSpy = vi.spyOn(api, "grokBuildLaunchAgent").mockResolvedValue({
      agent: { ...MACOS_AGENT, id: "gbagent_win1", name: "Windows release check", platform: "windows", status: "creating" },
      run: { ...FINISHED_RUN, id: "run-2", status: "creating", result: null },
      created: true,
    });
    vi.spyOn(api, "grokBuildStreamStart").mockResolvedValue("stream-1");
    vi.spyOn(api, "grokBuildStreamStop").mockResolvedValue();

    render(<GrokBuildAgentsSection organizationId="org-1" enabled />);

    await waitFor(() => expect(screen.getByTestId("grok-build-agent-row-gbagent_mac1")).toBeTruthy());

    fireEvent.click(screen.getByTestId("grok-build-open-launch"));
    await waitFor(() => expect(screen.getByTestId("grok-build-launch-dialog")).toBeTruthy());

    // Ubuntu enables branch selection; switching to Windows disables it with an explanation.
    const branchInput = screen.getByTestId("grok-build-branch-input") as HTMLInputElement;
    expect(branchInput.disabled).toBe(false);
    fireEvent.click(screen.getByTestId("grok-build-os-windows"));
    expect(branchInput.disabled).toBe(true);
    expect(screen.getByTestId("grok-build-branch-note").textContent).toMatch(/default branch/);

    fireEvent.change(screen.getByTestId("grok-build-prompt-input"), { target: { value: "Verify Windows installer build" } });
    fireEvent.click(screen.getByTestId("grok-build-launch-submit"));

    await waitFor(() => expect(launchSpy).toHaveBeenCalledOnce());
    expect(launchSpy.mock.calls[0]![1]).toMatchObject({
      repository: "https://github.com/acme/terminalx",
      platform: "windows",
      branch: null,
      prompt: "Verify Windows installer build",
      autoCreatePr: true,
    });
  });

  it("says only that loading failed, not that no key is connected, and tries again", async () => {
    vi.spyOn(api, "grokBuildProvider").mockRejectedValueOnce({ code: "cloud_workspace_unavailable" });
    render(<GrokBuildAgentsSection organizationId="org-1" enabled />);
    expect((await screen.findByRole("alert")).textContent).toContain("Could not reach the TerminalX cloud service");
    expect(screen.queryByTestId("grok-build-not-connected")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.getByTestId("grok-build-agent-row-gbagent_mac1")).toBeTruthy());
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("opens agent detail showing artifacts, PR link, and follow-up submission", async () => {
    const followUpSpy = vi.spyOn(api, "grokBuildSendFollowUp").mockResolvedValue({
      agent: { ...MACOS_AGENT, status: "running", latestRunId: "run-2" },
      run: { ...FINISHED_RUN, id: "run-2", status: "running", result: null },
    });
    vi.spyOn(api, "grokBuildStreamStart").mockResolvedValue("stream-2");
    vi.spyOn(api, "grokBuildStreamStop").mockResolvedValue();

    render(<GrokBuildAgentsSection organizationId="org-1" enabled />);
    await waitFor(() => expect(screen.getByTestId("grok-build-agent-row-gbagent_mac1")).toBeTruthy());

    fireEvent.click(screen.getByText("End-to-end macOS tests"));
    await waitFor(() => expect(screen.getByTestId("grok-build-detail-dialog")).toBeTruthy());
    await waitFor(() => expect(screen.getByTestId("grok-build-artifacts-list").textContent).toContain("e2e-recording.mp4"));
    expect(screen.getByTestId("grok-build-open-pr")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(api.grokBuildGetAgent).toHaveBeenCalledTimes(1);

    fireEvent.change(screen.getByTestId("grok-build-followup-input"), { target: { value: "Re-run dark theme checks" } });
    fireEvent.click(screen.getByTestId("grok-build-followup-submit"));
    await waitFor(() => expect(followUpSpy).toHaveBeenCalledWith("gbagent_mac1", { prompt: "Re-run dark theme checks" }, "org-1"));
  });

  it("receives early SSE events emitted before grokBuildStreamStart resolves", async () => {
    const runningAgent: GrokBuildAgent = { ...MACOS_AGENT, id: "gbagent_live1", status: "running", latestRunId: "run-live" };
    vi.spyOn(api, "grokBuildListAgents").mockResolvedValue({ agents: [runningAgent], nextCursor: null });
    vi.spyOn(api, "grokBuildGetAgent").mockResolvedValue({
      agent: runningAgent,
      latestRun: { ...FINISHED_RUN, id: "run-live", status: "running", result: null },
    });

    let streamHandler: ((ev: { payload: unknown }) => void) | null = null;
    vi.mocked(listen).mockImplementation(async (_event, handler) => {
      streamHandler = handler as (ev: { payload: unknown }) => void;
      return () => {
        streamHandler = null;
      };
    });

    let resolveStart!: (id: string) => void;
    vi.spyOn(api, "grokBuildStreamStart").mockImplementation((_agentId, _runId, options) => {
      const id = options?.streamId ?? "fallback";
      // Emit an SSE chunk synchronously BEFORE the invoke promise resolves.
      streamHandler?.({
        payload: {
          streamId: id,
          eventId: "ev-early-1",
          event: "assistant",
          data: JSON.stringify({ delta: "Booting Apple Silicon VM..." }),
          done: false,
          error: null,
        },
      });
      return new Promise<string>((resolve) => {
        resolveStart = resolve;
      });
    });
    vi.spyOn(api, "grokBuildStreamStop").mockResolvedValue();

    render(<GrokBuildAgentsSection organizationId="org-1" enabled />);
    await waitFor(() => expect(screen.getByTestId("grok-build-agent-row-gbagent_live1")).toBeTruthy());

    fireEvent.click(screen.getByText("End-to-end macOS tests"));
    await waitFor(() => expect(screen.getByTestId("grok-build-stream-log").textContent).toContain("Booting Apple Silicon VM..."));
    resolveStart("done-id");
  });
});
