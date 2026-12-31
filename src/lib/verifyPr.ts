import { invoke } from "@/lib/api";
import {
  WorkspaceRpcClientError,
  resolveUnifiedRpcClient,
  type UnifiedWorkspaceRoutingInput,
} from "@/lib/unifiedWorkspace";

export const VERIFY_PR_CAPABILITY = "verify-pr/1" as const;

export type VerifyPrRemoteOptions = UnifiedWorkspaceRoutingInput;

/** Where a PR verification workflow executes. */
export type VerifyTargetRuntime = "cloudVm" | "localVm" | "localHost";

/** State-machine lifecycle states of a PR verification run. */
export type VerifyPrRunState =
  | "queued"
  | "provisioningVm"
  | "bootingBranch"
  | "runningChecklist"
  | "recordingWalkthrough"
  | "publishingReport"
  | "passed"
  | "failed"
  | "cancelled";

/** Execution status of an individual checklist step. */
export type VerifyStepStatus =
  | "pending"
  | "running"
  | "passed"
  | "failed"
  | "skipped"
  | "cancelled";

export type FrameFormat = "png" | "jpeg";
export type WalkthroughMode = "video" | "storyboardFallback" | "disabled";
export type NarrationMode = "captionsOnly" | "captionsAndSpeech" | "none";

export type BrowserFlowAction =
  | { action: "navigate"; url: string }
  | { action: "assertText"; text: string; selector?: string | null }
  | { action: "click"; selector: string }
  | { action: "waitMs"; ms: number }
  | { action: "captureScreenshot"; label: string };

export interface ShellCommandStepSpec {
  id: string;
  label: string;
  type: "shellCommand";
  command: string;
  args?: string[];
  cwdRelative?: string | null;
  timeoutSecs?: number;
  expectedExitCode?: number;
  captureFrameAfter?: boolean;
}

export interface HttpHealthCheckStepSpec {
  id: string;
  label: string;
  type: "httpHealthCheck";
  url: string;
  expectedStatusMin?: number;
  expectedStatusMax?: number;
  timeoutSecs?: number;
  pollIntervalMs?: number;
}

export interface BrowserFlowStepSpec {
  id: string;
  label: string;
  type: "browserFlow";
  url: string;
  actions?: BrowserFlowAction[];
  timeoutSecs?: number;
  captureScreenshot?: boolean;
  rehearseBeforeRecord?: boolean;
  narrationCaption?: string | null;
}

export interface VisualAssertStepSpec {
  id: string;
  label: string;
  type: "visualAssert";
  url: string;
  viewportWidth?: number;
  viewportHeight?: number;
  fullPage?: boolean;
  snapshotLabel?: string;
  timeoutSecs?: number;
}

export type VerifyStepSpec =
  | ShellCommandStepSpec
  | HttpHealthCheckStepSpec
  | BrowserFlowStepSpec
  | VisualAssertStepSpec;

export interface VerifyPrRequest {
  repoSlug: string;
  prNumber: number;
  branch: string;
  headSha: string;
  workspaceDir: string;
  targetRuntime: VerifyTargetRuntime;
  checklist?: VerifyStepSpec[];
  recordVideo?: boolean;
  attachToPr?: boolean;
  vmId?: string | null;
  githubHost?: string | null;
}

export interface DevServerHint {
  scriptName: string;
  command: string;
  args: string[];
  url: string;
}

export interface VerifyRuntimeAvailability {
  localVmId?: string | null;
  localVmReason?: string | null;
  cloudVmId?: string | null;
  cloudVmReason?: string | null;
}

export interface SuggestedVerifyPlan {
  workspaceDir: string;
  targetRuntime: VerifyTargetRuntime;
  detectedEcosystems: string[];
  devServerHint?: DevServerHint | null;
  checklist: VerifyStepSpec[];
  warnings: string[];
  runtimeAvailability?: VerifyRuntimeAvailability | null;
}

export interface VerifyStateTransition {
  state: VerifyPrRunState;
  at: string;
  detail?: string | null;
}

export interface RuntimeProvisionHandle {
  runtime: VerifyTargetRuntime;
  runtimeId: string;
  workingDir: string;
  checkedOutSha?: string | null;
}

export interface VerifyStepResult {
  stepId: string;
  label: string;
  kind: "shellCommand" | "httpHealthCheck" | "browserFlow" | "visualAssert" | string;
  status: VerifyStepStatus;
  startedAt?: string | null;
  finishedAt?: string | null;
  durationMs?: number | null;
  exitCode?: number | null;
  httpStatus?: number | null;
  stdoutTail: string;
  stderrTail: string;
  outputTruncated: boolean;
  framePaths: string[];
  passedChecks?: string[];
  outcomeSummary?: string | null;
  error?: string | null;
}

export interface WalkthroughFrame {
  index: number;
  milestone: string;
  label: string;
  stepId?: string | null;
  capturedAt: string;
  format: FrameFormat;
  fileName: string;
  relativePath: string;
  absolutePath: string;
  byteSize: number;
  sha256: string;
  caption?: string | null;
  offsetMs?: number | null;
  durationMs?: number | null;
}

export interface WalkthroughArtifact {
  mode: WalkthroughMode;
  artifactDir: string;
  videoPath?: string | null;
  videoMime?: string | null;
  videoByteSize?: number | null;
  storyboardPath?: string | null;
  contactSheetPath?: string | null;
  captionsPath?: string | null;
  audioPath?: string | null;
  hasAudioTrack?: boolean;
  narrationMode?: NarrationMode;
  durationMs?: number | null;
  trimmedIdleMs?: number;
  frames: WalkthroughFrame[];
  fallbackReason?: string | null;
}

export interface PrCommentPublication {
  commentId: number;
  url: string;
  updatedExisting: boolean;
  publishedAt: string;
}

export interface VerifyPrRunRecord {
  runId: string;
  request: VerifyPrRequest;
  state: VerifyPrRunState;
  stateHistory: VerifyStateTransition[];
  createdAt: string;
  updatedAt: string;
  finishedAt?: string | null;
  durationMs?: number | null;
  runtimeHandle?: RuntimeProvisionHandle | null;
  steps: VerifyStepResult[];
  walkthrough?: WalkthroughArtifact | null;
  markdownReport?: string | null;
  prComment?: PrCommentPublication | null;
  redactionClean?: boolean;
  privateStringsFound?: number;
  error?: string | null;
}

export interface VerifyPrRunSummaryItem {
  runId: string;
  repoSlug: string;
  prNumber: number;
  branch: string;
  headSha: string;
  targetRuntime: VerifyTargetRuntime;
  state: VerifyPrRunState;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string | null;
  durationMs?: number | null;
  totalSteps: number;
  passedSteps: number;
  failedSteps: number;
  prComment?: PrCommentPublication | null;
  error?: string | null;
}

export interface VerifyRunSummary {
  totalSteps: number;
  passedSteps: number;
  failedSteps: number;
  skippedSteps: number;
  cancelledSteps: number;
  completedSteps: number;
  progressPercent: number;
  activeStepLabel: string | null;
  isTerminal: boolean;
}

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const REPO_SLUG_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const HEX_SHA_RE = /^[0-9a-fA-F]{7,40}$/;
const VM_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const GITHUB_PR_URL_RE =
  /^https?:\/\/([^/]+)\/([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)\/pull\/\d+(?:[/?#].*)?$/;

/** Extracts `owner/repo` and optional GitHub Enterprise hostname from a GitHub PR URL. */
export function parseGithubPrTarget(
  prUrl: string,
): { repoSlug: string; githubHost: string | null } | null {
  const match = prUrl.trim().match(GITHUB_PR_URL_RE);
  if (!match) return null;
  const host = match[1]!;
  const repoSlug = match[2]!;
  return {
    repoSlug,
    githubHost: host.toLowerCase() === "github.com" ? null : host,
  };
}

export function isTerminalVerifyState(state: VerifyPrRunState): boolean {
  return state === "passed" || state === "failed" || state === "cancelled";
}

export function formatVerifyRuntimeLabel(runtime: VerifyTargetRuntime): string {
  switch (runtime) {
    case "cloudVm":
      return "Cloud VM";
    case "localVm":
      return "Local VM";
    case "localHost":
      return "Local Host";
  }
}

export function supportsWalkthroughRecording(runtime: VerifyTargetRuntime): boolean {
  return runtime === "localHost";
}

function isLoopbackHostname(rawHost: string): boolean {
  const host = rawHost.toLowerCase();
  if (host === "localhost" || host === "::1" || host === "[::1]") {
    return true;
  }
  const octets = host.split(".");
  if (octets.length === 4 && octets.every((part) => /^\d{1,3}$/.test(part))) {
    const nums = octets.map((part) => Number(part));
    if (nums.every((n) => n >= 0 && n <= 255) && nums[0] === 127) {
      return true;
    }
  }
  return false;
}

function validateHttpUrl(raw: string, label: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || CONTROL_CHARS_RE.test(trimmed)) {
    return `${label} must be a valid HTTP or HTTPS URL.`;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return `${label} is not a valid URL.`;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return `${label} must use http:// or https://.`;
  }
  if (parsed.username || parsed.password) {
    return `${label} must not embed credentials.`;
  }
  if (!parsed.hostname) {
    return `${label} must include a hostname.`;
  }
  if (!isLoopbackHostname(parsed.hostname)) {
    return `${label} must target a loopback host (localhost, 127.0.0.1, or [::1]).`;
  }
  return null;
}

/** Client-side preflight validation mirroring the Rust plan validator. */
export function validateVerifyPrRequest(request: VerifyPrRequest): string | null {
  const slug = request.repoSlug.trim();
  if (!REPO_SLUG_RE.test(slug) || slug.includes("..") || slug.startsWith("-")) {
    return "Repository slug must be in 'owner/repo' format.";
  }
  if (!Number.isInteger(request.prNumber) || request.prNumber < 1 || request.prNumber > 999_999_999) {
    return "PR number must be a positive integer.";
  }
  const branch = request.branch.trim();
  if (
    !branch ||
    branch.length > 255 ||
    CONTROL_CHARS_RE.test(branch) ||
    /\s/.test(branch) ||
    branch.startsWith("-") ||
    branch.includes("..")
  ) {
    return "Branch name is invalid.";
  }
  if (!HEX_SHA_RE.test(request.headSha.trim())) {
    return "Head commit SHA must be 7 to 40 hexadecimal characters.";
  }
  const dir = request.workspaceDir.trim();
  if (!dir || dir.length > 4096 || CONTROL_CHARS_RE.test(dir)) {
    return "Workspace directory is required.";
  }
  const trimmedVmId = request.vmId?.trim() ?? "";
  if (
    (request.targetRuntime === "cloudVm" || request.targetRuntime === "localVm") &&
    !trimmedVmId
  ) {
    return `${formatVerifyRuntimeLabel(request.targetRuntime)} verification requires a bound guest VM runtime ID.`;
  }
  if (trimmedVmId && (!VM_ID_RE.test(trimmedVmId) || trimmedVmId.includes(".."))) {
    return "VM runtime ID contains invalid characters.";
  }

  const checklist = request.checklist ?? [];
  if (checklist.length > 32) {
    return "Checklist cannot exceed 32 steps.";
  }
  const seenIds = new Set<string>();
  for (const step of checklist) {
    const id = step.id.trim();
    if (!id || id.length > 64 || !/^[A-Za-z0-9_-]+$/.test(id)) {
      return `Step id '${step.id}' is invalid.`;
    }
    if (seenIds.has(id)) {
      return `Duplicate step id '${id}'.`;
    }
    seenIds.add(id);
    if (!step.label.trim() || CONTROL_CHARS_RE.test(step.label)) {
      return `Step '${id}' label is invalid.`;
    }

    switch (step.type) {
      case "shellCommand": {
        const cmd = step.command.trim();
        if (
          !cmd ||
          CONTROL_CHARS_RE.test(cmd) ||
          /\s/.test(cmd) ||
          cmd.startsWith("-") ||
          cmd.includes("=")
        ) {
          return `Step '${id}' command must be a single executable without whitespace, '=', or leading '-'.`;
        }
        if (step.timeoutSecs !== undefined && (step.timeoutSecs < 1 || step.timeoutSecs > 1800)) {
          return `Step '${id}' timeout must be between 1 and 1800 seconds.`;
        }
        break;
      }
      case "httpHealthCheck": {
        const urlErr = validateHttpUrl(step.url, `Step '${id}' URL`);
        if (urlErr) return urlErr;
        if (step.timeoutSecs !== undefined && (step.timeoutSecs < 1 || step.timeoutSecs > 300)) {
          return `Step '${id}' timeout must be between 1 and 300 seconds.`;
        }
        break;
      }
      case "browserFlow": {
        const urlErr = validateHttpUrl(step.url, `Step '${id}' URL`);
        if (urlErr) return urlErr;
        if (step.timeoutSecs !== undefined && (step.timeoutSecs < 1 || step.timeoutSecs > 600)) {
          return `Step '${id}' timeout must be between 1 and 600 seconds.`;
        }
        break;
      }
      case "visualAssert": {
        const urlErr = validateHttpUrl(step.url, `Step '${id}' URL`);
        if (urlErr) return urlErr;
        if (step.timeoutSecs !== undefined && (step.timeoutSecs < 1 || step.timeoutSecs > 300)) {
          return `Step '${id}' timeout must be between 1 and 300 seconds.`;
        }
        break;
      }
    }
  }
  return null;
}

/** Aggregate progress and step counts for a live or finished verification run. */
export function summarizeVerifyRun(run: VerifyPrRunRecord): VerifyRunSummary {
  let passedSteps = 0;
  let failedSteps = 0;
  let skippedSteps = 0;
  let cancelledSteps = 0;
  let activeStepLabel: string | null = null;

  for (const step of run.steps) {
    switch (step.status) {
      case "passed":
        passedSteps += 1;
        break;
      case "failed":
        failedSteps += 1;
        break;
      case "skipped":
        skippedSteps += 1;
        break;
      case "cancelled":
        cancelledSteps += 1;
        break;
      case "running":
        if (activeStepLabel === null) activeStepLabel = step.label;
        break;
      case "pending":
        break;
    }
  }

  const totalSteps = run.steps.length;
  const completedSteps = passedSteps + failedSteps + skippedSteps + cancelledSteps;
  const isTerminal = isTerminalVerifyState(run.state);
  const progressPercent = isTerminal
    ? 100
    : totalSteps === 0
      ? 0
      : Math.round((completedSteps / totalSteps) * 100);

  return {
    totalSteps,
    passedSteps,
    failedSteps,
    skippedSteps,
    cancelledSteps,
    completedSteps,
    progressPercent,
    activeStepLabel,
    isTerminal,
  };
}

/** Check whether a remote workspace advertises `verify-pr/1`. */
export async function isRemoteVerifyPrSupported(
  remote?: VerifyPrRemoteOptions,
): Promise<boolean> {
  const ctx = await resolveUnifiedRpcClient(remote);
  if (!ctx.isRemote) return true;
  return Boolean(ctx.client && ctx.hasCapability(VERIFY_PR_CAPABILITY));
}

function requireRemoteVerifyPrClient(
  ctx: Awaited<ReturnType<typeof resolveUnifiedRpcClient>>,
  method: string,
) {
  if (!ctx.client || !ctx.hasCapability(VERIFY_PR_CAPABILITY)) {
    throw new WorkspaceRpcClientError(
      "capability_not_granted",
      "Remote workspace does not advertise verify-pr/1 capability.",
      method,
    );
  }
  return ctx.client;
}

/**
 * Typed unified local-or-remote client for the 1-Click "Verify & Record PR"
 * workflow engine. Routes through `verifyPr.*` over `WorkspaceRpcClient` when
 * a remote target/client is provided, or local Tauri `invoke` otherwise.
 */
export const verifyPr = {
  suggestPlan: async (
    workspaceDir: string,
    targetRuntime?: VerifyTargetRuntime,
    remote?: VerifyPrRemoteOptions,
  ): Promise<SuggestedVerifyPlan> => {
    if (remote) {
      const ctx = await resolveUnifiedRpcClient(remote);
      if (ctx.isRemote) {
        const client = requireRemoteVerifyPrClient(ctx, "verifyPr.suggest");
        return client.verifyPr.suggest<SuggestedVerifyPlan>({
          targetRuntime: targetRuntime ?? null,
          ...(ctx.repo ? { repo: ctx.repo } : {}),
          ...(ctx.projectId ? { projectId: ctx.projectId } : {}),
        });
      }
    }
    return invoke<SuggestedVerifyPlan>("verify_pr_suggest_plan", {
      workspaceDir,
      targetRuntime: targetRuntime ?? null,
    });
  },

  start: async (
    request: VerifyPrRequest,
    remote?: VerifyPrRemoteOptions,
  ): Promise<VerifyPrRunRecord> => {
    if (remote) {
      const ctx = await resolveUnifiedRpcClient(remote);
      if (ctx.isRemote) {
        const client = requireRemoteVerifyPrClient(ctx, "verifyPr.run");
        return client.verifyPr.run<VerifyPrRunRecord>({
          ...request,
          ...(ctx.repo ? { repo: ctx.repo } : {}),
          ...(ctx.projectId ? { projectId: ctx.projectId } : {}),
        });
      }
    }
    return invoke<VerifyPrRunRecord>("verify_pr_start", { request });
  },

  status: async (
    runId: string,
    remote?: VerifyPrRemoteOptions,
  ): Promise<VerifyPrRunRecord> => {
    if (remote) {
      const ctx = await resolveUnifiedRpcClient(remote);
      if (ctx.isRemote) {
        const client = requireRemoteVerifyPrClient(ctx, "verifyPr.status");
        return client.verifyPr.status<VerifyPrRunRecord>(runId);
      }
    }
    return invoke<VerifyPrRunRecord>("verify_pr_status", { runId });
  },

  listRuns: async (
    filter?: { repoSlug?: string; prNumber?: number },
    remote?: VerifyPrRemoteOptions,
  ): Promise<VerifyPrRunSummaryItem[]> => {
    if (remote) {
      const ctx = await resolveUnifiedRpcClient(remote);
      if (ctx.isRemote) {
        const client = requireRemoteVerifyPrClient(ctx, "verifyPr.list");
        return client.verifyPr.list<VerifyPrRunSummaryItem>({
          repoSlug: filter?.repoSlug ?? null,
          prNumber: filter?.prNumber ?? null,
          ...(ctx.projectId ? { projectId: ctx.projectId } : {}),
        });
      }
    }
    return invoke<VerifyPrRunSummaryItem[]>("verify_pr_list_runs", {
      repoSlug: filter?.repoSlug ?? null,
      prNumber: filter?.prNumber ?? null,
    });
  },

  cancel: async (
    runId: string,
    remote?: VerifyPrRemoteOptions,
  ): Promise<VerifyPrRunRecord> => {
    if (remote) {
      const ctx = await resolveUnifiedRpcClient(remote);
      if (ctx.isRemote) {
        const client = requireRemoteVerifyPrClient(ctx, "verifyPr.cancel");
        return client.verifyPr.cancel<VerifyPrRunRecord>(runId);
      }
    }
    return invoke<VerifyPrRunRecord>("verify_pr_cancel", { runId });
  },

  renderReport: (runId: string) =>
    invoke<string>("verify_pr_render_report", { runId }),

  publishComment: (runId: string) =>
    invoke<PrCommentPublication>("verify_pr_publish_comment", { runId }),
};
