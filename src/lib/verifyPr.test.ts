import { beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.fn();

vi.mock("@/lib/api", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
  workspaceConnection: vi.fn(async () => null),
}));

import {
  VERIFY_PR_CAPABILITY,
  formatVerifyIsolationBadge,
  formatVerifyRuntimeLabel,
  isRemoteVerifyPrSupported,
  isTerminalVerifyState,
  summarizeVerifyRun,
  supportsWalkthroughRecording,
  validateVerifyPrRequest,
  verifyPr,
  type VerifyPrRequest,
  type VerifyPrRunRecord,
} from "./verifyPr";
import {
  WorkspaceRpcClient,
  createRemoteWorkspaceTransport,
} from "./unifiedWorkspace";

function validRequest(): VerifyPrRequest {
  return {
    repoSlug: "terminalx-ai/terminalx",
    prNumber: 42,
    branch: "feat/p3-verify-pr",
    headSha: "abcdef1234567890abcdef1234567890abcdef12",
    workspaceDir: "/tmp/demo-workspace",
    targetRuntime: "localHost",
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
        id: "health",
        label: "Dev server health",
        type: "httpHealthCheck",
        url: "http://127.0.0.1:5173",
        timeoutSecs: 45,
      },
      {
        id: "smoke",
        label: "Smoke flow",
        type: "browserFlow",
        url: "http://127.0.0.1:5173",
        actions: [{ action: "assertText", text: "Ready" }],
        timeoutSecs: 60,
      },
      {
        id: "visual",
        label: "Hero screenshot",
        type: "visualAssert",
        url: "http://127.0.0.1:5173",
        viewportWidth: 1280,
        viewportHeight: 720,
        timeoutSecs: 30,
      },
    ],
    recordVideo: true,
    attachToPr: false,
  };
}

describe("verifyPr IPC and validation helpers", () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  it("maps all seven Tauri commands with expected argument keys", async () => {
    const req = validRequest();
    invokeMock.mockResolvedValue({ ok: true });

    await verifyPr.suggestPlan("/tmp/demo-workspace", "localVm");
    expect(invokeMock).toHaveBeenLastCalledWith("verify_pr_suggest_plan", {
      workspaceDir: "/tmp/demo-workspace",
      targetRuntime: "localVm",
    });

    await verifyPr.start(req);
    expect(invokeMock).toHaveBeenLastCalledWith("verify_pr_start", { request: req });

    await verifyPr.status("vpr-123");
    expect(invokeMock).toHaveBeenLastCalledWith("verify_pr_status", { runId: "vpr-123" });

    await verifyPr.listRuns({ repoSlug: "terminalx-ai/terminalx", prNumber: 42 });
    expect(invokeMock).toHaveBeenLastCalledWith("verify_pr_list_runs", {
      repoSlug: "terminalx-ai/terminalx",
      prNumber: 42,
    });

    await verifyPr.listRuns();
    expect(invokeMock).toHaveBeenLastCalledWith("verify_pr_list_runs", {
      repoSlug: null,
      prNumber: null,
    });

    await verifyPr.cancel("vpr-123");
    expect(invokeMock).toHaveBeenLastCalledWith("verify_pr_cancel", { runId: "vpr-123" });

    await verifyPr.renderReport("vpr-123");
    expect(invokeMock).toHaveBeenLastCalledWith("verify_pr_render_report", { runId: "vpr-123" });

    await verifyPr.publishComment("vpr-123");
    expect(invokeMock).toHaveBeenLastCalledWith("verify_pr_publish_comment", { runId: "vpr-123" });
  });

  it("accepts a valid verification request and rejects malformed inputs", () => {
    expect(validateVerifyPrRequest(validRequest())).toBeNull();

    expect(
      validateVerifyPrRequest({ ...validRequest(), repoSlug: "not-a-slug" }),
    ).toContain("owner/repo");

    expect(validateVerifyPrRequest({ ...validRequest(), prNumber: 0 })).toContain("positive integer");

    expect(
      validateVerifyPrRequest({ ...validRequest(), branch: "feat/bad\nline" }),
    ).toContain("Branch");

    expect(validateVerifyPrRequest({ ...validRequest(), headSha: "zzzzzz" })).toContain("SHA");

    expect(
      validateVerifyPrRequest({
        ...validRequest(),
        checklist: [
          {
            id: "bad-url",
            label: "Bad URL",
            type: "httpHealthCheck",
            url: "http://user:pass@127.0.0.1:5173",
          },
        ],
      }),
    ).toContain("credentials");

    expect(
      validateVerifyPrRequest({
        ...validRequest(),
        checklist: [
          {
            id: "huge-timeout",
            label: "Slow shell",
            type: "shellCommand",
            command: "pnpm",
            timeoutSecs: 99999,
          },
        ],
      }),
    ).toContain("1800");

    expect(
      validateVerifyPrRequest({
        ...validRequest(),
        checklist: [
          { id: "dup", label: "One", type: "shellCommand", command: "pnpm" },
          { id: "dup", label: "Two", type: "shellCommand", command: "cargo" },
        ],
      }),
    ).toContain("Duplicate");

    // Reject Cloud VM / Local VM without a bound vmId or with unsafe vmId characters
    expect(
      validateVerifyPrRequest({ ...validRequest(), targetRuntime: "cloudVm", vmId: null }),
    ).toContain("bound guest VM runtime ID");
    expect(
      validateVerifyPrRequest({ ...validRequest(), targetRuntime: "localVm", vmId: "" }),
    ).toContain("bound guest VM runtime ID");
    for (const badVmId of ["--flag", "-x", ".hidden", "../escape", "vm;rm -rf /", "vm id"]) {
      expect(
        validateVerifyPrRequest({ ...validRequest(), targetRuntime: "localVm", vmId: badVmId }),
      ).toContain("invalid characters");
    }
    expect(
      validateVerifyPrRequest({ ...validRequest(), targetRuntime: "cloudVm", vmId: "vm-cloud-01" }),
    ).toBeNull();

    // Reject non-loopback / SSRF URLs
    for (const forbidden of [
      "http://169.254.169.254/latest/meta-data",
      "http://10.0.0.1:8080/health",
      "http://192.168.1.5:5173",
      "https://example.com/",
    ]) {
      expect(
        validateVerifyPrRequest({
          ...validRequest(),
          checklist: [
            { id: "ssrf", label: "SSRF", type: "httpHealthCheck", url: forbidden },
          ],
        }),
      ).toContain("loopback");
    }
    expect(
      validateVerifyPrRequest({
        ...validRequest(),
        checklist: [
          { id: "v6-loopback", label: "IPv6 loopback", type: "httpHealthCheck", url: "http://[::1]:5173" },
        ],
      }),
    ).toBeNull();
  });

  it("summarizes live and terminal run states accurately", () => {
    expect(isTerminalVerifyState("passed")).toBe(true);
    expect(isTerminalVerifyState("failed")).toBe(true);
    expect(isTerminalVerifyState("cancelled")).toBe(true);
    expect(isTerminalVerifyState("runningChecklist")).toBe(false);
    expect(formatVerifyRuntimeLabel("cloudVm")).toBe("Cloud VM");
    expect(formatVerifyRuntimeLabel("localVm")).toBe("Local VM");
    expect(formatVerifyRuntimeLabel("localHost")).toBe("Local Host");
    expect(formatVerifyIsolationBadge("cloudVm")).toBe("Cloud Workspace Guest");
    expect(formatVerifyIsolationBadge("localVm")).toBe("Local VM Guest");
    expect(formatVerifyIsolationBadge("localHost")).toBe("Local Detached Clone");
    expect(supportsWalkthroughRecording("localHost")).toBe(true);
    expect(supportsWalkthroughRecording("localVm")).toBe(false);
    expect(supportsWalkthroughRecording("cloudVm")).toBe(false);

    const run: VerifyPrRunRecord = {
      runId: "vpr-abc",
      request: validRequest(),
      state: "runningChecklist",
      stateHistory: [{ state: "queued", at: "2026-12-21T08:00:00Z" }],
      createdAt: "2026-12-21T08:00:00Z",
      updatedAt: "2026-12-21T08:00:10Z",
      steps: [
        {
          stepId: "typecheck",
          label: "TypeScript typecheck",
          kind: "shellCommand",
          status: "passed",
          stdoutTail: "",
          stderrTail: "",
          outputTruncated: false,
          framePaths: [],
        },
        {
          stepId: "health",
          label: "Dev server health",
          kind: "httpHealthCheck",
          status: "running",
          stdoutTail: "",
          stderrTail: "",
          outputTruncated: false,
          framePaths: [],
        },
        {
          stepId: "smoke",
          label: "Smoke flow",
          kind: "browserFlow",
          status: "pending",
          stdoutTail: "",
          stderrTail: "",
          outputTruncated: false,
          framePaths: [],
        },
        {
          stepId: "visual",
          label: "Hero screenshot",
          kind: "visualAssert",
          status: "pending",
          stdoutTail: "",
          stderrTail: "",
          outputTruncated: false,
          framePaths: [],
        },
      ],
    };

    const summary = summarizeVerifyRun(run);
    expect(summary).toEqual({
      totalSteps: 4,
      passedSteps: 1,
      failedSteps: 0,
      skippedSteps: 0,
      cancelledSteps: 0,
      completedSteps: 1,
      progressPercent: 25,
      activeStepLabel: "Dev server health",
      isTerminal: false,
    });

    const finishedSummary = summarizeVerifyRun({ ...run, state: "passed" });
    expect(finishedSummary.isTerminal).toBe(true);
    expect(finishedSummary.progressPercent).toBe(100);
  });
});

describe("verifyPr unified local/remote parity", () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  function makeRemoteClient(capabilities: readonly string[]) {
    const calls: { method: string; params: Record<string, unknown> }[] = [];
    const client = new WorkspaceRpcClient(
      createRemoteWorkspaceTransport({
        target: { kind: "cloud", organizationId: "org-1", workspaceId: "ws-9" },
        hasCapability: (cap) => capabilities.includes(cap),
        request: async (method, params) => {
          const payload = (params ?? {}) as Record<string, unknown>;
          calls.push({ method, params: payload });
          if (method === "verifyPr.suggest") {
            return { workspaceDir: "/workspace", targetRuntime: "localHost", detectedEcosystems: ["node"], checklist: [], warnings: [] } as never;
          }
          if (method === "verifyPr.list") {
            return { runs: [{ runId: "vpr-remote-1", prNumber: 42, state: "passed" }] } as never;
          }
          return { runId: "vpr-remote-1", state: method === "verifyPr.cancel" ? "cancelled" : "queued" } as never;
        },
        subscribe: () => () => {},
      }),
    );
    return { client, calls };
  }

  it("routes suggestPlan, start, status, listRuns, and cancel through WorkspaceRpcClient when verify-pr/1 is advertised", async () => {
    const { client, calls } = makeRemoteClient([VERIFY_PR_CAPABILITY]);
    expect(await isRemoteVerifyPrSupported({ client })).toBe(true);

    const remote = { client, projectId: "proj-7", repo: "." };
    const plan = await verifyPr.suggestPlan("/workspace", "localHost", remote);
    expect(plan.detectedEcosystems).toEqual(["node"]);

    const started = await verifyPr.start(validRequest(), remote);
    expect(started.runId).toBe("vpr-remote-1");

    const status = await verifyPr.status("vpr-remote-1", remote);
    expect(status.runId).toBe("vpr-remote-1");

    const runs = await verifyPr.listRuns({ repoSlug: "terminalx-ai/terminalx", prNumber: 42 }, remote);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.runId).toBe("vpr-remote-1");

    const cancelled = await verifyPr.cancel("vpr-remote-1", remote);
    expect(cancelled.state).toBe("cancelled");

    expect(invokeMock).not.toHaveBeenCalled();
    expect(calls.map((c) => c.method)).toEqual([
      "verifyPr.suggest",
      "verifyPr.run",
      "verifyPr.status",
      "verifyPr.list",
      "verifyPr.cancel",
    ]);
    expect(calls[0]?.params).toMatchObject({ targetRuntime: "localHost", projectId: "proj-7", repo: "." });
    expect(calls[1]?.params).toMatchObject({ prNumber: 42, projectId: "proj-7", repo: "." });
    await client.close();
  });

  it("refuses remote verifyPr calls cleanly when an older remote runtime lacks verify-pr/1", async () => {
    const { client } = makeRemoteClient(["git/1"]);
    expect(await isRemoteVerifyPrSupported({ client })).toBe(false);

    await expect(verifyPr.suggestPlan("/workspace", "localHost", { client })).rejects.toThrow(/verify-pr\/1/);
    await expect(verifyPr.start(validRequest(), { client })).rejects.toThrow(/verify-pr\/1/);
    await expect(verifyPr.status("vpr-1", { client })).rejects.toThrow(/verify-pr\/1/);
    await expect(verifyPr.listRuns(undefined, { client })).rejects.toThrow(/verify-pr\/1/);
    await expect(verifyPr.cancel("vpr-1", { client })).rejects.toThrow(/verify-pr\/1/);
    expect(invokeMock).not.toHaveBeenCalled();
    await client.close();
  });
});
