import { act, cleanup, fireEvent, render as rtlRender, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import type {
  PrCommentPublication,
  SuggestedVerifyPlan,
  VerifyPrRequest,
  VerifyPrRunRecord,
} from "@/lib/verifyPr";

const mocks = vi.hoisted(() => ({
  suggestPlan: vi.fn<(workspaceDir: string, runtime?: string) => Promise<SuggestedVerifyPlan>>(),
  start: vi.fn<(request: VerifyPrRequest) => Promise<VerifyPrRunRecord>>(),
  status: vi.fn<(runId: string) => Promise<VerifyPrRunRecord>>(),
  cancel: vi.fn<(runId: string) => Promise<VerifyPrRunRecord>>(),
  renderReport: vi.fn<(runId: string) => Promise<string>>(),
  publishComment: vi.fn<(runId: string) => Promise<PrCommentPublication>>(),
  openExternalWebUrl: vi.fn<(url: string) => Promise<void>>(),
  copyText: vi.fn<(text: string) => Promise<void>>(async () => {}),
}));

vi.mock("@/lib/verifyPr", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/verifyPr")>();
  return {
    ...actual,
    verifyPr: {
      suggestPlan: mocks.suggestPlan,
      start: mocks.start,
      status: mocks.status,
      listRuns: vi.fn(async () => []),
      cancel: mocks.cancel,
      renderReport: mocks.renderReport,
      publishComment: mocks.publishComment,
    },
  };
});

const render = (ui: Parameters<typeof rtlRender>[0]) => rtlRender(ui, { wrapper: TooltipProvider });

vi.mock("@/lib/externalUrl", () => ({
  openExternalWebUrl: mocks.openExternalWebUrl,
}));

vi.mock("@/lib/clipboard", () => ({
  copyText: mocks.copyText,
}));

const { VerifyPrCard } = await import("./VerifyPrCard");
const { parseGithubPrTarget } = await import("@/lib/verifyPr");

const DEFAULT_PROPS = {
  repoSlug: "acme/runtime-gateway",
  prNumber: 418,
  branch: "feat/session-mcp-policy",
  headSha: "e84b2c1a9f0011223344556677889900aabbccdd",
  workspaceDir: "/repos/runtime-gateway",
  pollIntervalMs: 50,
};

function samplePlan(runtime: "cloudVm" | "localVm" | "localHost" = "localHost"): SuggestedVerifyPlan {
  return {
    workspaceDir: "/repos/runtime-gateway",
    targetRuntime: runtime,
    detectedEcosystems: ["node", "vite"],
    devServerHint: {
      scriptName: "dev",
      command: "pnpm",
      args: ["run", "dev"],
      url: "http://127.0.0.1:4173",
    },
    checklist: [
      {
        id: "typecheck",
        label: "TypeScript typecheck",
        type: "shellCommand",
        command: "pnpm",
        args: ["run", "typecheck"],
        timeoutSecs: 180,
      },
      {
        id: "unit-tests",
        label: "Unit tests",
        type: "shellCommand",
        command: "pnpm",
        args: ["test"],
        timeoutSecs: 300,
      },
      {
        id: "e2e-flow",
        label: "Browser E2E flow",
        type: "browserFlow",
        url: "http://127.0.0.1:4173",
        actions: [{ action: "assertText", text: "Session-scoped policy active" }],
        timeoutSecs: 60,
      },
    ],
    warnings: [],
  };
}

function runningRunRecord(): VerifyPrRunRecord {
  return {
    runId: "vpr-418",
    request: {
      ...DEFAULT_PROPS,
      targetRuntime: "localHost",
      checklist: samplePlan().checklist,
      recordVideo: true,
      attachToPr: false,
      vmId: null,
    },
    state: "runningChecklist",
    stateHistory: [
      { state: "queued", at: "2026-12-21T08:00:00Z" },
      { state: "runningChecklist", at: "2026-12-21T08:00:02Z" },
    ],
    createdAt: "2026-12-21T08:00:00Z",
    updatedAt: "2026-12-21T08:00:05Z",
    runtimeHandle: {
      runtime: "localHost",
      runtimeId: "local-host-vpr418",
      workingDir: "/tmp/terminalx-verify-wt-vpr418/checkout",
      checkedOutSha: DEFAULT_PROPS.headSha,
    },
    steps: [
      {
        stepId: "typecheck",
        label: "TypeScript typecheck",
        kind: "shellCommand",
        status: "passed",
        durationMs: 4200,
        exitCode: 0,
        stdoutTail: "0 errors",
        stderrTail: "",
        outputTruncated: false,
        framePaths: [],
      },
      {
        stepId: "unit-tests",
        label: "Unit tests",
        kind: "shellCommand",
        status: "running",
        stdoutTail: "",
        stderrTail: "",
        outputTruncated: false,
        framePaths: [],
      },
      {
        stepId: "e2e-flow",
        label: "Browser E2E flow",
        kind: "browserFlow",
        status: "pending",
        stdoutTail: "",
        stderrTail: "",
        outputTruncated: false,
        framePaths: [],
      },
    ],
  };
}

function passedRunRecord(): VerifyPrRunRecord {
  return {
    ...runningRunRecord(),
    state: "passed",
    finishedAt: "2026-12-21T08:00:28Z",
    durationMs: 28000,
    steps: [
      {
        stepId: "typecheck",
        label: "TypeScript typecheck",
        kind: "shellCommand",
        status: "passed",
        durationMs: 4200,
        exitCode: 0,
        stdoutTail: "",
        stderrTail: "",
        outputTruncated: false,
        framePaths: [],
      },
      {
        stepId: "unit-tests",
        label: "Unit tests",
        kind: "shellCommand",
        status: "passed",
        durationMs: 11800,
        exitCode: 0,
        stdoutTail: "",
        stderrTail: "",
        outputTruncated: false,
        framePaths: [],
      },
      {
        stepId: "e2e-flow",
        label: "Browser E2E flow",
        kind: "browserFlow",
        status: "passed",
        durationMs: 9400,
        httpStatus: 200,
        stdoutTail: "",
        stderrTail: "",
        outputTruncated: false,
        framePaths: ["/tmp/vpr-418/frame-01.png", "/tmp/vpr-418/frame-02.png"],
      },
    ],
    walkthrough: {
      mode: "video",
      artifactDir: "/tmp/vpr-418",
      videoPath: "/tmp/vpr-418/walkthrough.mp4",
      videoMime: "video/mp4",
      storyboardPath: "/tmp/vpr-418/storyboard.json",
      frames: [
        {
          index: 0,
          milestone: "boot",
          label: "Cold boot branch",
          stepId: "typecheck",
          capturedAt: "2026-12-21T08:00:04Z",
          format: "png",
          fileName: "01-boot.png",
          relativePath: "frames/01-boot.png",
          absolutePath: "/tmp/vpr-418/frames/01-boot.png",
          byteSize: 48120,
          sha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        },
        {
          index: 1,
          milestone: "assert",
          label: "MCP policy enforcement block",
          stepId: "e2e-flow",
          capturedAt: "2026-12-21T08:00:19Z",
          format: "png",
          fileName: "02-policy.png",
          relativePath: "frames/02-policy.png",
          absolutePath: "/tmp/vpr-418/frames/02-policy.png",
          byteSize: 64512,
          sha256: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        },
      ],
    },
    markdownReport: "## TerminalX PR Verification\n\nAll 3 steps passed.",
  };
}

beforeEach(() => {
  mocks.suggestPlan.mockReset();
  mocks.start.mockReset();
  mocks.status.mockReset();
  mocks.cancel.mockReset();
  mocks.renderReport.mockReset();
  mocks.publishComment.mockReset();
  mocks.openExternalWebUrl.mockReset();
  mocks.copyText.mockReset();
  mocks.copyText.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

describe("parseGithubPrTarget", () => {
  it("parses standard GitHub and GitHub Enterprise PR URLs and rejects invalid URLs", () => {
    expect(parseGithubPrTarget("https://github.com/acme/runtime-gateway/pull/418")).toEqual({
      repoSlug: "acme/runtime-gateway",
      githubHost: null,
    });
    expect(parseGithubPrTarget("https://github.enterprise.test/acme/widgets/pull/63")).toEqual({
      repoSlug: "acme/widgets",
      githubHost: "github.enterprise.test",
    });
    expect(parseGithubPrTarget("https://example.test/pull/62")).toBeNull();
    expect(parseGithubPrTarget("https://gitlab.com/acme/app/-/merge_requests/12")).toBeNull();
  });
});

describe("VerifyPrCard", () => {
  it("defaults to localHost with unbound VM runtimes disabled, and enables bound VM runtimes with vmId", async () => {
    mocks.suggestPlan.mockImplementation(async (_dir, rt) =>
      samplePlan((rt as "cloudVm" | "localVm" | "localHost") ?? "localHost"),
    );

    const { rerender } = render(<VerifyPrCard {...DEFAULT_PROPS} />);

    await waitFor(() =>
      expect(mocks.suggestPlan).toHaveBeenCalledWith("/repos/runtime-gateway", "localHost"),
    );
    expect(await screen.findByTestId("verify-suggested-step-typecheck")).toBeTruthy();
    expect(screen.getByTestId("verify-suggested-step-unit-tests")).toBeTruthy();
    expect(screen.getByTestId("verify-suggested-step-e2e-flow")).toBeTruthy();
    expect(screen.getByTestId("verify-runtime-subtitle").textContent).toContain("on this computer");

    const cloudBtn = screen.getByTestId("verify-runtime-cloudVm") as HTMLButtonElement;
    const localVmBtn = screen.getByTestId("verify-runtime-localVm") as HTMLButtonElement;
    expect(cloudBtn.disabled).toBe(true);
    expect(localVmBtn.disabled).toBe(true);
    expect(cloudBtn.title).toContain("has none running");
    expect(localVmBtn.title).toContain("has none running");

    // When bound VM runtime IDs are supplied, VM buttons unlock and pass vmId on start
    rerender(
      <VerifyPrCard {...DEFAULT_PROPS} cloudVmId="cloud-vm-9" localVmId="local-vm-4" />,
    );
    expect((screen.getByTestId("verify-runtime-localVm") as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByTestId("verify-runtime-cloudVm") as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(screen.getByTestId("verify-runtime-localVm"));
    await waitFor(() =>
      expect(mocks.suggestPlan).toHaveBeenCalledWith("/repos/runtime-gateway", "localVm"),
    );
    expect(screen.getByTestId("verify-runtime-subtitle").textContent).toContain("own Linux machine");

    fireEvent.click(screen.getByTestId("verify-runtime-cloudVm"));
    await waitFor(() =>
      expect(mocks.suggestPlan).toHaveBeenCalledWith("/repos/runtime-gateway", "cloudVm"),
    );
    expect(screen.getByTestId("verify-runtime-subtitle").textContent).toContain("this workspace’s cloud VM");

    // Recording is not offered on guest VMs and sends recordVideo: false (#16)
    expect(screen.queryByTestId("verify-record-video-toggle")).toBeNull();

    mocks.start.mockResolvedValue(passedRunRecord());
    fireEvent.click(screen.getByTestId("verify-start-button"));
    await waitFor(() =>
      expect(mocks.start).toHaveBeenCalledWith(
        expect.objectContaining({
          targetRuntime: "cloudVm",
          vmId: "cloud-vm-9",
          recordVideo: false,
        }),
      ),
    );
  });

  it("starts a run, polls live checklist updates, displays walkthrough frames, and publishes report to GitHub PR", async () => {
    mocks.suggestPlan.mockResolvedValue(samplePlan("localHost"));
    mocks.start.mockResolvedValue(runningRunRecord());
    mocks.status.mockResolvedValue(passedRunRecord());
    mocks.publishComment.mockResolvedValue({
      commentId: 89412,
      url: "https://github.com/acme/runtime-gateway/pull/418#issuecomment-89412",
      updatedExisting: false,
      publishedAt: "2026-12-21T08:01:00Z",
    });

    const onPublished = vi.fn();
    render(<VerifyPrCard {...DEFAULT_PROPS} onPublished={onPublished} />);

    await screen.findByTestId("verify-suggested-step-typecheck");

    // Start 1-click verification
    fireEvent.click(screen.getByTestId("verify-start-button"));

    await waitFor(() => expect(mocks.start).toHaveBeenCalledTimes(1));
    expect(mocks.start).toHaveBeenCalledWith(
      expect.objectContaining({
        repoSlug: "acme/runtime-gateway",
        prNumber: 418,
        branch: "feat/session-mcp-policy",
        headSha: DEFAULT_PROPS.headSha,
        workspaceDir: "/repos/runtime-gateway",
        targetRuntime: "localHost",
        vmId: null,
        recordVideo: true,
        attachToPr: false,
      }),
    );

    // Live running state shows progress bar, fresh copy indicator, and step statuses
    expect(await screen.findByTestId("verify-progress-bar")).toBeTruthy();
    expect(screen.getByTestId("verify-isolation-badge").textContent).toContain("fresh copy");
    expect(screen.getByTestId("verify-step-typecheck").getAttribute("data-step-status")).toBe("passed");
    expect(screen.getByTestId("verify-step-unit-tests").getAttribute("data-step-status")).toBe("running");

    // Polling finishes and displays captioned demo player
    await waitFor(() =>
      expect(screen.getByTestId("verify-run-state").textContent).toBe("Passed"),
    );
    expect(screen.getByTestId("verify-demo-player")).toBeTruthy();
    expect(screen.getByTestId("verify-demo-caption").textContent).toBe("Cold boot branch");

    // Scrub timeline to second frame caption
    fireEvent.change(screen.getByTestId("verify-demo-scrubber"), { target: { value: "2500" } });
    expect(screen.getByTestId("verify-demo-caption").textContent).toBe("MCP policy enforcement block");

    // Publish report to GitHub PR
    const publishBtn = screen.getByTestId("verify-publish-button") as HTMLButtonElement;
    expect(publishBtn.disabled).toBe(false);
    expect(publishBtn.textContent).toBe("Post to pull request");
    fireEvent.click(publishBtn);

    await waitFor(() => expect(mocks.publishComment).toHaveBeenCalledWith("vpr-418"));
    expect(onPublished).toHaveBeenCalledWith(
      expect.objectContaining({
        commentId: 89412,
        url: "https://github.com/acme/runtime-gateway/pull/418#issuecomment-89412",
      }),
    );
    expect(screen.getByTestId("verify-footer-status").textContent).toContain(
      "Posted to pull request #418",
    );
    // Posted once: the button that did it gives way to the way to it.
    expect(screen.queryByTestId("verify-publish-button")).toBeNull();
  });

  it("retries status polling with backoff after transient errors instead of stopping permanently", async () => {
    mocks.suggestPlan.mockResolvedValue(samplePlan("localHost"));
    mocks.start.mockResolvedValue(runningRunRecord());
    let attempts = 0;
    mocks.status.mockImplementation(async () => {
      attempts += 1;
      if (attempts <= 2) {
        throw new Error(`Transient IPC timeout #${attempts}`);
      }
      return passedRunRecord();
    });

    render(<VerifyPrCard {...DEFAULT_PROPS} pollIntervalMs={20} />);
    await screen.findByTestId("verify-suggested-step-typecheck");

    fireEvent.click(screen.getByTestId("verify-start-button"));
    await screen.findByTestId("verify-progress-bar");

    // Transient error is shown initially, then polling recovers cleanly to Passed
    await waitFor(() =>
      expect(screen.getByTestId("verify-run-state").textContent).toBe("Passed"),
    );
    expect(attempts).toBe(3);
    expect(screen.queryByTestId("verify-error-banner")).toBeNull();
  });

  it("cancels an active verification run cleanly", async () => {
    mocks.suggestPlan.mockResolvedValue(samplePlan("localHost"));
    mocks.start.mockResolvedValue(runningRunRecord());
    // Keep polling pending so run stays active until cancel is clicked
    mocks.status.mockImplementation(() => new Promise(() => {}));
    mocks.cancel.mockResolvedValue({
      ...runningRunRecord(),
      state: "cancelled",
      steps: runningRunRecord().steps.map((step) =>
        step.status === "running" || step.status === "pending"
          ? { ...step, status: "cancelled" }
          : step,
      ),
    });

    render(<VerifyPrCard {...DEFAULT_PROPS} pollIntervalMs={60_000} />);
    await screen.findByTestId("verify-suggested-step-typecheck");

    fireEvent.click(screen.getByTestId("verify-start-button"));
    const cancelBtn = await screen.findByTestId("verify-cancel-button");
    fireEvent.click(cancelBtn);

    await waitFor(() => expect(mocks.cancel).toHaveBeenCalledWith("vpr-418"));
    await waitFor(() =>
      expect(screen.getByTestId("verify-run-state").textContent).toBe("Stopped"),
    );
    expect(screen.getByTestId("verify-step-unit-tests").getAttribute("data-step-status")).toBe("cancelled");
  });

  it("renders failed step stderr output and storyboard fallback reason", async () => {
    mocks.suggestPlan.mockResolvedValue(samplePlan("localVm"));
    const failedRun: VerifyPrRunRecord = {
      ...passedRunRecord(),
      state: "failed",
      error: "Checklist step 'unit-tests' exited with status 1",
      steps: [
        passedRunRecord().steps[0]!,
        {
          stepId: "unit-tests",
          label: "Unit tests",
          kind: "shellCommand",
          status: "failed",
          durationMs: 3100,
          exitCode: 1,
          stdoutTail: "",
          stderrTail: "AssertionError: expected 403 to equal 200",
          outputTruncated: false,
          framePaths: [],
          error: "Process exited with code 1",
        },
      ],
      walkthrough: {
        mode: "storyboardFallback",
        artifactDir: "/tmp/vpr-418",
        frames: passedRunRecord().walkthrough!.frames,
        fallbackReason: "ffmpeg not found on host; saved PNG keyframes",
      },
    };
    mocks.start.mockResolvedValue(failedRun);

    render(<VerifyPrCard {...DEFAULT_PROPS} defaultRuntime="localVm" localVmId="local-vm-1" />);
    await screen.findByTestId("verify-suggested-step-typecheck");

    fireEvent.click(screen.getByTestId("verify-start-button"));

    const errorBanner = await screen.findByTestId("verify-error-banner");
    expect(errorBanner.textContent).toContain("Checklist step 'unit-tests' exited with status 1");
    const failedStep = screen.getByTestId("verify-step-unit-tests");
    expect(failedStep.getAttribute("data-step-status")).toBe("failed");
    expect(failedStep.textContent).toContain("AssertionError: expected 403 to equal 200");
    // Storyboard fallback plays seamlessly inside the clean demo player without exposing ffmpeg jargon
    expect(screen.getByTestId("verify-demo-player")).toBeTruthy();
    expect(screen.getByTestId("verify-demo-caption").textContent).toBe("Cold boot branch");
    expect(screen.getByTestId("verify-pr-card").textContent).not.toContain("ffmpeg not found");
  });

  it("copies rendered markdown report from overflow menu and surfaces preflight validation errors", async () => {
    mocks.suggestPlan.mockResolvedValue(samplePlan("localHost"));
    const runWithoutMarkdown = { ...passedRunRecord(), markdownReport: null };
    mocks.start.mockResolvedValue(runWithoutMarkdown);
    mocks.renderReport.mockResolvedValue("## Rendered Verify Report");

    const { rerender } = render(<VerifyPrCard {...DEFAULT_PROPS} />);
    await screen.findByTestId("verify-suggested-step-typecheck");

    fireEvent.click(screen.getByTestId("verify-start-button"));
    const overflowBtn = await screen.findByTestId("verify-overflow-menu-button");

    // Open overflow menu and click "Copy markdown"
    fireEvent.pointerDown(overflowBtn, { button: 0, ctrlKey: false });
    const copyItem = await screen.findByTestId("verify-copy-markdown-item");
    expect(copyItem.textContent).toBe("Copy markdown");
    fireEvent.click(copyItem);
    await waitFor(() => expect(mocks.renderReport).toHaveBeenCalledWith("vpr-418"));
    await waitFor(() => expect(mocks.copyText).toHaveBeenCalledWith("## Rendered Verify Report"));
    expect(await screen.findByTestId("verify-copied-indicator")).toBeTruthy();

    // Preflight validation rejects invalid headSha before invoking verifyPr.start
    mocks.start.mockClear();
    rerender(<VerifyPrCard {...DEFAULT_PROPS} headSha="not-hex" />);
    await act(async () => {
      fireEvent.click(screen.getByTestId("verify-start-button"));
    });
    expect(mocks.start).not.toHaveBeenCalled();
    expect(within(screen.getByTestId("verify-error-banner")).getByText(/SHA/)).toBeTruthy();
  });

  it("auto-selects a bound guest VM discovered via suggested plan runtimeAvailability and shows isolation badges", async () => {
    const localContainerId = "a".repeat(64);
    mocks.suggestPlan.mockImplementation(async (_dir, rt) => ({
      ...samplePlan((rt as "cloudVm" | "localVm" | "localHost") ?? "localHost"),
      runtimeAvailability: {
        localVmId: localContainerId,
        localVmReason: null,
        cloudVmId: null,
        cloudVmReason: "No authenticated Cloud VM SSH connection configured",
      },
    }));
    mocks.start.mockResolvedValue({
      ...passedRunRecord(),
      request: {
        ...passedRunRecord().request,
        targetRuntime: "localVm",
        vmId: localContainerId,
      },
      runtimeHandle: {
        runtime: "localVm",
        runtimeId: localContainerId,
        workingDir: "/tmp/terminalx-verify-vpr-418/checkout",
        checkedOutSha: DEFAULT_PROPS.headSha,
      },
    });

    render(<VerifyPrCard {...DEFAULT_PROPS} />);

    // Auto-selects bound Local VM discovered from suggestPlan runtimeAvailability
    await waitFor(() =>
      expect(screen.getByTestId("verify-runtime-localVm").getAttribute("aria-checked")).toBe("true"),
    );
    const cloudBtn = screen.getByTestId("verify-runtime-cloudVm") as HTMLButtonElement;
    expect(cloudBtn.disabled).toBe(true);
    expect(cloudBtn.title).toContain("No authenticated Cloud VM SSH connection configured");

    fireEvent.click(screen.getByTestId("verify-start-button"));
    await waitFor(() =>
      expect(mocks.start).toHaveBeenCalledWith(
        expect.objectContaining({
          targetRuntime: "localVm",
          vmId: localContainerId,
        }),
      ),
    );
    expect(await screen.findByTestId("verify-isolation-badge")).toBeTruthy();
    expect(screen.getByTestId("verify-isolation-badge").textContent).toContain("Local VM");
  });

  it("displays Cloud Workspace Guest badge for cloud VM verification runs and never auto-selects global cloudVmId", async () => {
    mocks.suggestPlan.mockImplementation(async (_dir, rt) => ({
      ...samplePlan((rt as "cloudVm" | "localVm" | "localHost") ?? "localHost"),
      runtimeAvailability: {
        localVmId: null,
        localVmReason: "Local VM stopped",
        // Even if a backend returns a global cloudVmId, the card must ignore it (#1).
        cloudVmId: "unrelated-org-vm",
        cloudVmReason: null,
      },
    }));

    const { rerender } = render(<VerifyPrCard {...DEFAULT_PROPS} />);
    await waitFor(() => expect(mocks.suggestPlan).toHaveBeenCalled());
    expect(screen.getByTestId("verify-runtime-localHost").getAttribute("aria-checked")).toBe("true");
    expect((screen.getByTestId("verify-runtime-cloudVm") as HTMLButtonElement).disabled).toBe(true);

    // Explicit workspace-bound cloudVmId unlocks Cloud VM and shows honest Cloud Workspace Guest badge.
    mocks.start.mockResolvedValue({
      ...passedRunRecord(),
      request: {
        ...passedRunRecord().request,
        targetRuntime: "cloudVm",
        vmId: "ws-cloud-77",
        recordVideo: false,
      },
      runtimeHandle: {
        runtime: "cloudVm",
        runtimeId: "ws-cloud-77",
        workingDir: "/tmp/terminalx-verify-vpr-418/checkout",
        checkedOutSha: DEFAULT_PROPS.headSha,
      },
    });

    rerender(<VerifyPrCard {...DEFAULT_PROPS} cloudVmId="ws-cloud-77" defaultRuntime="cloudVm" />);
    fireEvent.click(screen.getByTestId("verify-runtime-cloudVm"));
    fireEvent.click(screen.getByTestId("verify-start-button"));
    await waitFor(() =>
      expect(mocks.start).toHaveBeenCalledWith(
        expect.objectContaining({
          targetRuntime: "cloudVm",
          vmId: "ws-cloud-77",
          recordVideo: false,
        }),
      ),
    );
    expect(await screen.findByTestId("verify-isolation-badge")).toBeTruthy();
    expect(screen.getByTestId("verify-isolation-badge").textContent).toContain("Cloud VM");
  });

  it("never silently falls back to localHost when a selected VM is unavailable or disconnects (#2) and hides isolation badge on failed provisioning (#16)", async () => {
    mocks.suggestPlan.mockImplementation(async (_dir, rt) => ({
      ...samplePlan((rt as "cloudVm" | "localVm" | "localHost") ?? "localVm"),
      runtimeAvailability: {
        localVmId: null,
        localVmReason: "Local VM container is stopped",
        cloudVmId: null,
        cloudVmReason: null,
      },
    }));

    const { rerender } = render(
      <VerifyPrCard {...DEFAULT_PROPS} defaultRuntime="localVm" localVmId="local-vm-99" />,
    );
    await waitFor(() => expect(mocks.suggestPlan).toHaveBeenCalled());
    expect(screen.getByTestId("verify-runtime-localVm").getAttribute("aria-checked")).toBe("true");
    expect((screen.getByTestId("verify-start-button") as HTMLButtonElement).disabled).toBe(false);

    // VM disconnects (localVmId becomes null): runtime MUST stay on localVm, Verify button disables,
    // and notice instructs explicit click on Local Detached Clone.
    rerender(<VerifyPrCard {...DEFAULT_PROPS} defaultRuntime="localVm" localVmId={null} />);
    expect(screen.getByTestId("verify-runtime-localVm").getAttribute("aria-checked")).toBe("true");
    expect(screen.getByTestId("verify-runtime-localHost").getAttribute("aria-checked")).toBe("false");
    expect((screen.getByTestId("verify-start-button") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("verify-runtime-unavailable-notice").textContent).toContain(
      "This computer",
    );

    // Explicit click on Local Detached Clone opts into localHost and re-enables Verify.
    fireEvent.click(screen.getByTestId("verify-runtime-localHost"));
    expect(screen.getByTestId("verify-runtime-localHost").getAttribute("aria-checked")).toBe("true");
    expect((screen.getByTestId("verify-start-button") as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByTestId("verify-runtime-unavailable-notice")).toBeNull();

    // Failed provisioning (runtimeHandle: null) must NOT render the isolation badge (#16).
    mocks.start.mockResolvedValue({
      ...passedRunRecord(),
      state: "failed",
      runtimeHandle: null,
      error: "Provisioning failed",
      walkthrough: null,
    });
    fireEvent.click(screen.getByTestId("verify-start-button"));
    await screen.findByTestId("verify-error-banner");
    expect(screen.queryByTestId("verify-isolation-badge")).toBeNull();
  });

  it("renders results-first Opus 5.6 layout order: header, proven checks, captioned demo player, and actions with privacy line", async () => {
    mocks.suggestPlan.mockResolvedValue(samplePlan("localHost"));
    const resultsRun: VerifyPrRunRecord = {
      ...passedRunRecord(),
      redactionClean: true,
      privateStringsFound: 0,
      steps: [
        {
          stepId: "expired-code",
          label: "Expired code browser check",
          kind: "browserFlow",
          status: "passed",
          durationMs: 3200,
          httpStatus: 200,
          stdoutTail: "",
          stderrTail: "",
          outputTruncated: false,
          framePaths: ["/tmp/vpr-418/frames/01-expired.png"],
          passedChecks: ["An expired code shows an error and keeps focus in the field"],
        },
        {
          stepId: "valid-code",
          label: "Valid code browser check",
          kind: "browserFlow",
          status: "passed",
          durationMs: 2800,
          httpStatus: 200,
          stdoutTail: "",
          stderrTail: "",
          outputTruncated: false,
          framePaths: ["/tmp/vpr-418/frames/02-valid.png"],
          passedChecks: ["A valid code signs in and opens the dashboard"],
        },
      ],
      walkthrough: {
        mode: "video",
        artifactDir: "/tmp/vpr-418",
        videoPath: "/tmp/vpr-418/walkthrough.mp4",
        videoMime: "video/mp4",
        captionsPath: "/tmp/vpr-418/captions.vtt",
        hasAudioTrack: true,
        narrationMode: "captionsAndSpeech",
        durationMs: 5000,
        trimmedIdleMs: 42000,
        frames: [
          {
            index: 1,
            milestone: "Expired code",
            label: "expired-code",
            stepId: "expired-code",
            capturedAt: "2026-12-21T08:00:04Z",
            format: "png",
            fileName: "0001-expired-code.png",
            relativePath: "frames/0001-expired-code.png",
            absolutePath: "/tmp/vpr-418/frames/0001-expired-code.png",
            byteSize: 48120,
            sha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            caption: "An expired code shows an error and keeps focus in the field",
            offsetMs: 0,
            durationMs: 2500,
          },
          {
            index: 2,
            milestone: "Valid code",
            label: "valid-code",
            stepId: "valid-code",
            capturedAt: "2026-12-21T08:00:48Z",
            format: "png",
            fileName: "0002-valid-code.png",
            relativePath: "frames/0002-valid-code.png",
            absolutePath: "/tmp/vpr-418/frames/0002-valid-code.png",
            byteSize: 64512,
            sha256: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            caption: "A valid code signs in and opens the dashboard",
            offsetMs: 2500,
            durationMs: 2500,
          },
        ],
      },
    };
    mocks.start.mockResolvedValue(resultsRun);
    mocks.renderReport.mockResolvedValue("## Verification report");

    render(<VerifyPrCard {...DEFAULT_PROPS} />);
    await screen.findByTestId("verify-suggested-step-typecheck");
    fireEvent.click(screen.getByTestId("verify-start-button"));

    const header = await screen.findByTestId("verify-result-header");
    const checks = screen.getByTestId("verify-checks-section");
    const player = screen.getByTestId("verify-demo-player");
    const actions = screen.getByTestId("verify-actions-section");

    // 1. Exact top-to-bottom DOM order: Header -> Checks -> Demo player -> Actions
    expect(header.compareDocumentPosition(checks) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(checks.compareDocumentPosition(player) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(player.compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // Result header: Pull request #418, Passed StateWord, checks in a fresh copy with SHA tooltip
    expect(header.textContent).toContain("Pull request #418");
    expect(screen.getByTestId("verify-run-state").textContent).toBe("Passed");
    const meta = screen.getByTestId("verify-result-meta");
    expect(meta.textContent).toContain("2 checks in a fresh copy");
    expect(meta.getAttribute("title")).toContain(DEFAULT_PROPS.headSha);

    // Checks section shows plain-word proven outcomes (not internal jargon)
    expect(checks.textContent).toContain("An expired code shows an error and keeps focus in the field");
    expect(checks.textContent).toContain("A valid code signs in and opens the dashboard");
    const cardText = screen.getByTestId("verify-pr-card").textContent ?? "";
    expect(cardText).not.toContain("42s thinking cut");
    expect(cardText).not.toContain("On-device voice");
    expect(cardText).not.toContain("idempotent PR comment");
    expect(cardText).not.toContain("Step 1 of 2");
    expect(cardText).not.toContain("Frame 1 of 2");

    // Demo player: captions overlaid, single play bar with play/pause, scrubber, time, captions, mute
    expect(screen.getByTestId("verify-demo-caption").textContent).toBe(
      "An expired code shows an error and keeps focus in the field",
    );
    expect(screen.getByTestId("verify-demo-time").textContent).toBe("0:00 / 0:05");
    expect(screen.getByTestId("verify-demo-play-toggle")).toBeTruthy();
    const scrubber = screen.getByTestId("verify-demo-scrubber") as HTMLInputElement;
    fireEvent.change(scrubber, { target: { value: "3000" } });
    expect(screen.getByTestId("verify-demo-caption").textContent).toBe(
      "A valid code signs in and opens the dashboard",
    );
    expect(screen.getByTestId("verify-demo-time").textContent).toBe("0:03 / 0:05");

    // Captions toggle hides and restores overlay
    const captionsBtn = screen.getByTestId("verify-demo-captions-toggle");
    fireEvent.click(captionsBtn);
    expect(screen.queryByTestId("verify-demo-caption")).toBeNull();
    fireEvent.click(captionsBtn);
    expect(screen.getByTestId("verify-demo-caption")).toBeTruthy();

    // Mute toggle is hidden when there is no video with an audio track
    expect(screen.queryByTestId("verify-demo-mute-toggle")).toBeNull();

    // Actions: Run again + Post to pull request (single solid button) + quiet privacy line
    expect(screen.getByTestId("verify-start-button").textContent).toBe("Run again");
    expect(screen.getByTestId("verify-publish-button").textContent).toBe("Post to pull request");
    expect(screen.getByTestId("verify-privacy-line").textContent).toBe(
      "No secrets or private paths found",
    );
  });

  it("shows exact redaction warning when secrets or private paths were scrubbed", async () => {
    mocks.suggestPlan.mockResolvedValue(samplePlan("localHost"));
    mocks.start.mockResolvedValue({
      ...passedRunRecord(),
      redactionClean: false,
      privateStringsFound: 2,
    });

    render(<VerifyPrCard {...DEFAULT_PROPS} />);
    await screen.findByTestId("verify-suggested-step-typecheck");
    fireEvent.click(screen.getByTestId("verify-start-button"));

    const privacy = await screen.findByTestId("verify-privacy-line");
    expect(privacy.textContent).toBe("2 secrets or private paths were removed from this report");
  });
});
