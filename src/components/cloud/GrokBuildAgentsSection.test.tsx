import { listen } from "@tauri-apps/api/event";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GrokBuildAgentsSection } from "./GrokBuildAgentsSection";
import { api, type GrokBuildAgent, type GrokBuildProviderSummary, type GrokBuildRun } from "@/lib/api";

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));
const confirmInApp = vi.hoisted(() => vi.fn(async (_request: object) => false));
vi.mock("@/lib/confirm", async (original) => ({ ...(await original<typeof import("@/lib/confirm")>()), confirmInApp }));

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

  it("shows nothing of one organization under another, not even when the other cannot be read", async () => {
    const { rerender } = render(<GrokBuildAgentsSection organizationId="org-1" enabled />);
    await screen.findByTestId("grok-build-agent-row-gbagent_mac1");
    fireEvent.click(screen.getByTestId("grok-build-open-launch"));
    fireEvent.change(await screen.findByTestId("grok-build-repo-input"), { target: { value: "https://github.com/acme/private" } });

    // A late answer for the first organization, and none for the second.
    let late!: (answer: { agents: GrokBuildAgent[]; nextCursor: null }) => void;
    vi.spyOn(api, "grokBuildListAgents").mockReturnValue(new Promise((resolve) => { late = resolve; }));
    fireEvent.click(screen.getByRole("button", { name: "Refresh Grok Build agents", hidden: true }));
    await waitFor(() => expect(late).toBeTruthy());
    vi.spyOn(api, "grokBuildProvider").mockRejectedValue({ code: "cloud_workspace_unavailable" });
    rerender(<GrokBuildAgentsSection organizationId="org-2" enabled />);
    expect((await screen.findByRole("alert")).textContent).toContain("Could not reach the TerminalX cloud service");
    await act(async () => late({ agents: [MACOS_AGENT], nextCursor: null }));
    expect(screen.queryByTestId("grok-build-agent-row-gbagent_mac1")).toBeNull();
    expect(screen.queryByTestId("grok-build-launch-dialog")).toBeNull();
  });

  it("asks again under the same key after an uncertain start, also when it was closed or its page was left", async () => {
    const launch = vi.spyOn(api, "grokBuildLaunchAgent").mockRejectedValue({ code: "cloud_provider_unavailable", retryWithSameIdempotencyKey: true });
    const list = vi.mocked(api.grokBuildListAgents);
    const start = async (task?: string) => {
      fireEvent.click(await screen.findByTestId("grok-build-open-launch"));
      const prompt = await screen.findByTestId("grok-build-prompt-input") as HTMLTextAreaElement;
      await waitFor(() => expect((screen.getByTestId("grok-build-repo-input") as HTMLInputElement).value).not.toBe(""));
      if (task) fireEvent.change(prompt, { target: { value: task } });
      return prompt;
    };
    const submit = async (times: number) => {
      fireEvent.click(screen.getByTestId("grok-build-launch-submit"));
      await waitFor(() => expect(launch).toHaveBeenCalledTimes(times));
      await waitFor(() => expect(screen.getByTestId("grok-build-launch-error")).toBeTruthy());
    };
    const view = render(<GrokBuildAgentsSection organizationId="org-9" enabled />);
    await start("Check the installer");
    const read = list.mock.calls.length;
    await submit(1);
    // The list may show it already.
    await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(read));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect((await start()).value).toBe("Check the installer");
    expect(screen.getByTestId("grok-build-launch-error").textContent).toContain("It is not certain that the agent started");
    expect(screen.getByTestId("grok-build-launch-submit").textContent).toBe("Try again");
    await submit(2);

    view.unmount();
    render(<GrokBuildAgentsSection organizationId="org-9" enabled />);
    await start();
    await submit(3);
    const keys = launch.mock.calls.map(([key]) => key);
    expect(new Set(keys).size).toBe(1);

    // Another task is another start, and the first may be running: that is asked first.
    fireEvent.change(screen.getByTestId("grok-build-prompt-input"), { target: { value: "Check the updater" } });
    expect(screen.getByTestId("grok-build-launch-submit").textContent).toBe("Start on Ubuntu");
    launch.mockRejectedValue({ code: "grok_build_model_invalid" });
    confirmInApp.mockResolvedValueOnce(false);
    fireEvent.click(screen.getByTestId("grok-build-launch-submit"));
    await waitFor(() => expect(confirmInApp).toHaveBeenCalledWith(expect.objectContaining({ title: "Start another agent?" })));
    expect(launch).toHaveBeenCalledTimes(3);
    confirmInApp.mockResolvedValueOnce(true);
    fireEvent.click(screen.getByTestId("grok-build-launch-submit"));
    await waitFor(() => expect(launch).toHaveBeenCalledTimes(4));
    expect(launch.mock.calls[3]![0]).not.toBe(keys[0]);
    // That one certainly did not start. The first is as uncertain as before, with its key.
    await waitFor(() => expect((screen.getByTestId("grok-build-launch-submit") as HTMLButtonElement).disabled).toBe(false));
    fireEvent.change(screen.getByTestId("grok-build-prompt-input"), { target: { value: "Check the installer" } });
    expect(screen.getByTestId("grok-build-launch-submit").textContent).toBe("Try again");
    launch.mockResolvedValue({ agent: { ...MACOS_AGENT, id: "gbagent_first" }, run: FINISHED_RUN, created: true });
    fireEvent.click(screen.getByTestId("grok-build-launch-submit"));
    await waitFor(() => expect(launch).toHaveBeenCalledTimes(5));
    expect(launch.mock.calls[4]![0]).toBe(keys[0]);
    expect(await screen.findByTestId("grok-build-agent-row-gbagent_first")).toBeTruthy();
  });

  it("does not send a start again while the first is on its way, also from a page opened anew", async () => {
    let answer!: (value: { agent: GrokBuildAgent; run: GrokBuildRun; created: boolean }) => void;
    const launch = vi.spyOn(api, "grokBuildLaunchAgent").mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    const first = render(<GrokBuildAgentsSection organizationId="org-8" enabled />);
    fireEvent.click(await screen.findByTestId("grok-build-open-launch"));
    await waitFor(() => expect((screen.getByTestId("grok-build-repo-input") as HTMLInputElement).value).not.toBe(""));
    fireEvent.change(screen.getByTestId("grok-build-prompt-input"), { target: { value: "Check the installer" } });
    fireEvent.click(screen.getByTestId("grok-build-launch-submit"));
    await waitFor(() => expect(launch).toHaveBeenCalledTimes(1));
    first.unmount();

    render(<GrokBuildAgentsSection organizationId="org-8" enabled />);
    fireEvent.click(await screen.findByTestId("grok-build-open-launch"));
    const submit = await screen.findByTestId("grok-build-launch-submit") as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fireEvent.submit(submit.closest("form")!);
    await act(async () => answer({ agent: { ...MACOS_AGENT, id: "gbagent_new" }, run: FINISHED_RUN, created: true }));
    expect(launch).toHaveBeenCalledTimes(1);
    expect(await screen.findByTestId("grok-build-agent-row-gbagent_new")).toBeTruthy();
    expect(screen.queryByTestId("grok-build-launch-dialog")).toBeNull();
  });

  it("does not take a start for a changed one because the platforms were known later", async () => {
    const launch = vi.spyOn(api, "grokBuildLaunchAgent").mockRejectedValue({ code: "cloud_provider_unavailable", retryWithSameIdempotencyKey: true });
    const view = render(<GrokBuildAgentsSection organizationId="org-7" enabled />);
    fireEvent.click(await screen.findByTestId("grok-build-open-launch"));
    await waitFor(() => expect((screen.getByTestId("grok-build-repo-input") as HTMLInputElement).value).not.toBe(""));
    fireEvent.change(screen.getByTestId("grok-build-prompt-input"), { target: { value: "Check the installer" } });
    fireEvent.change(screen.getByTestId("grok-build-branch-input"), { target: { value: "release" } });
    fireEvent.click(screen.getByTestId("grok-build-launch-submit"));
    await screen.findByTestId("grok-build-launch-error");
    view.unmount();
    vi.spyOn(api, "grokBuildProvider").mockResolvedValue({ ...CONNECTED_PROVIDER, platforms: [{ id: "ubuntu", label: "Ubuntu", beta: false, branchSelection: false }] });
    render(<GrokBuildAgentsSection organizationId="org-7" enabled />);
    fireEvent.click(await screen.findByTestId("grok-build-open-launch"));
    await waitFor(() => expect(screen.getByTestId("grok-build-launch-submit").textContent).toBe("Try again"));
    fireEvent.click(screen.getByTestId("grok-build-launch-submit"));
    await waitFor(() => expect(launch).toHaveBeenCalledTimes(2));
    expect(launch.mock.calls[1]).toEqual(launch.mock.calls[0]);
    expect(launch.mock.calls[0]![1]).toMatchObject({ branch: "release" });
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
