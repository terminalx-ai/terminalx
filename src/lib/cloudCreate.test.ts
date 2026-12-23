import { describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({ ...(await importOriginal<typeof import("@tauri-apps/api/core")>()), invoke }));
import type { CloudWorkspaceClientError, CloudWorkspaceSnapshot } from "@/lib/api";
import { lifecycleErrorMessage } from "@/lib/cloudLifecycle";
import {
  CreateRefused,
  createErrorMessage,
  mentionsAgentLogins,
  createWorkspace,
  failureMessage,
  launchFailed,
  launchLatency,
  launchLatencyText,
  phaseOf,
  RUNTIME_PICKUP_MS,
  runtimeNotPickedUp,
  validBranch,
  validateForm,
  type CreateApi,
  type CreateForm,
  type PendingCreate,
} from "./cloudCreate";

const form = (patch: Partial<CreateForm> = {}): CreateForm => ({
  name: "Fix login",
  provider: "box",
  repositories: [
    { cloneUrl: "https://github.com/acme/app.git", fullName: "acme/app", ref: "main" },
    { cloneUrl: "https://github.com/acme/lib.git", fullName: "acme/lib", ref: "" },
  ],
  prompt: "Fix the login",
  agent: "claude",
  model: "sonnet",
  effort: "high",
  mode: "acceptEdits",
  accessMode: "private",
  ...patch,
});

const snapshot = (patch: { workspace?: object; operation?: object } = {}): CloudWorkspaceSnapshot =>
  ({
    workspace: { id: "ws-1", orgId: "org-1", name: "Fix login", provider: "box", state: "provisioning", accessMode: "private", createdAt: 1, updatedAt: 1, releaseDisposition: null, ...patch.workspace },
    operation: { id: "op-1", workspaceId: "ws-1", type: "create", action: null, state: "queued", stage: "queued", cancelable: true, createdAt: 1, updatedAt: 1, lastProviderContactAt: null, nextAttemptAt: null, retryReason: null, errorCode: null, progress: null, events: null, ...patch.operation },
  }) as CloudWorkspaceSnapshot;

const launch = (phase: string, extra: object = {}) => ({
  launchId: "launch_1", phase, state: "pending", workBranch: "terminalx/fix-login-3f9a2c1b7d4e", agent: "claude", model: null, effort: null, mode: null,
  hasPrompt: true, category: null, sessionId: null, tabId: null,
  timings: { requestedAt: 1000, bootingAt: null, authenticatingAt: null, syncingAt: null, startingAgentAt: null, runningAt: null, failedAt: null },
  ...extra,
});

function fakeApi(overrides: Partial<CreateApi> = {}) {
  const calls: string[] = [];
  const api: CreateApi = {
    cloudWorkspacePreflight: vi.fn(async () => {
      calls.push("preflight");
      return { ready: true, checks: [{ kind: "repository", cloneUrl: "https://github.com/acme/app.git", status: "verified" as const, errorCode: null, retryable: false }] };
    }),
    cloudWorkspaceSetup: vi.fn(async () => {
      calls.push("setup");
      return { defaults: { sourceId: "s", locationId: "l", machineClassId: "m", idleSuspendMinutes: 10, retentionDays: 30, networkPolicy: "relay-only" } } as never;
    }),
    cloudWorkspaceQuote: vi.fn(async () => {
      calls.push("quote");
      return { id: "quote-1" } as never;
    }),
    cloudWorkspaceCreate: vi.fn(async () => {
      calls.push("create");
      return snapshot();
    }),
    ...overrides,
  };
  return { api, calls };
}

const clientError = (code: string, retryWithSameIdempotencyKey: boolean): CloudWorkspaceClientError =>
  ({ code, status: null, retryable: false, retryAfterSeconds: null, retryWithSameIdempotencyKey, requiresOriginalAccountContext: false }) as CloudWorkspaceClientError;

describe("validation", () => {
  it("follows git's branch rules", () => {
    for (const good of ["main", "feature/fast-launch", "release-1.2"]) expect(validBranch(good)).toBe(true);
    expect(validBranch("a".repeat(200))).toBe(true);
    expect(validBranch("a".repeat(201))).toBe(false);
    for (const bad of ["", "-x", "a..b", "a b", "a~1", "a:b", "a.lock", "a/", "/a", ".a", "a//b", "a@{1}", "@"]) expect(validBranch(bad)).toBe(false);
  });

  it("checks names, refs, duplicates, count and prompt size before anything is sent", () => {
    expect(validateForm(form())).toEqual({});
    expect(validateForm(form({ name: "  " })).name).toBeTruthy();
    expect(validateForm(form({ provider: null })).provider).toBeTruthy();
    expect(validateForm(form({ repositories: [{ cloneUrl: "https://github.com/acme/app.git", fullName: "acme/app", ref: "bad..ref" }] }))["ref:0"]).toBeTruthy();
    expect(
      validateForm(form({ repositories: [form().repositories[0], { ...form().repositories[0], cloneUrl: "https://github.com/ACME/app" }] })).repositories,
    ).toMatch(/twice/);
    expect(validateForm(form({ repositories: Array.from({ length: 6 }, (_, i) => ({ cloneUrl: `https://github.com/acme/r${i}.git`, fullName: `acme/r${i}`, ref: "" })) })).repositories).toBeTruthy();
    expect(validateForm(form({ prompt: "é".repeat(16 * 1024 + 1) })).prompt).toBeTruthy();
  });
});

describe("createWorkspace", () => {
  it("checks, quotes and creates with the repositories and launch intent", async () => {
    const { api, calls } = fakeApi();
    const steps: string[] = [];
    const kept: (PendingCreate | null)[] = [];
    await createWorkspace(api, form(), { onStep: (step) => steps.push(step), onPending: (p) => kept.push(p), newKey: () => "key-1", now: () => 5 });
    expect(calls).toEqual(["preflight", "setup", "quote", "create"]);
    expect(steps).toEqual(["checking", "quoting", "creating"]);
    expect(api.cloudWorkspacePreflight).toHaveBeenCalledWith([
      { cloneUrl: "https://github.com/acme/app.git", ref: "main" },
      { cloneUrl: "https://github.com/acme/lib.git", ref: null },
    ], null, "claude");
    expect(api.cloudWorkspaceCreate).toHaveBeenCalledWith({
      name: "Fix login",
      quoteId: "quote-1",
      accessMode: "private",
      confirmProviderSpend: true,
      idempotencyKey: "key-1",
      repositories: [
        { cloneUrl: "https://github.com/acme/app.git", ref: "main" },
        { cloneUrl: "https://github.com/acme/lib.git", ref: null },
      ],
      launch: { agent: "claude", model: "sonnet", effort: "high", mode: "acceptEdits", prompt: "Fix the login" },
    }, null);
    // Kept while in flight, dropped once the server answered.
    expect(kept.at(0)?.idempotencyKey).toBe("key-1");
    expect(kept.at(-1)).toBeNull();
  });

  // PRO-372: connected in the web console, new machines paused: never "connect a compute provider".
  it("says a connected provider's new machines are paused, and who can allow them", () => {
    expect(createErrorMessage("cloud_provider_creation_paused", "Boat", true)).toBe(
      "Boat is connected, but new machines are paused for this organization. Allow them in Settings → Organizations, under Cloud compute.",
    );
    expect(createErrorMessage("cloud_provider_creation_paused", "Boat and Hetzner", false)).toBe(
      "Boat and Hetzner are connected, but new machines are paused for this organization. An owner or admin can allow them in Settings → Organizations, under Cloud compute.",
    );
  });

  it("explains the server's paused refusal as paused", () => {
    expect(createErrorMessage("cloud_provider_creation_disabled", "Boat", false)).toBe(
      "Boat is connected, but new machines are paused for this organization. An owner or admin can allow them in Settings → Organizations, under Cloud compute.",
    );
  });

  it("tells a member who connects a compute provider, and an owner or admin to connect one", () => {
    expect(createErrorMessage("cloud_provider_connection_required", null, false)).toBe(
      "No compute provider is connected for this organization. An owner or admin connects one in Settings → Organizations, under Cloud compute.",
    );
    expect(createErrorMessage("cloud_provider_connection_required", null, true)).toBe("Connect a compute provider in Settings first.");
    expect(createErrorMessage("cloud_provider_connection_required")).toBe("Connect a compute provider in Settings first.");
  });

  it("says a hidden provider is not offered rather than naming its code", () => {
    expect(createErrorMessage("cloud_provider_disabled")).toBe("This provider isn't offered right now. Choose another provider.");
  });

  it("stops at a failed preflight without quoting", async () => {
    const { api, calls } = fakeApi({
      cloudWorkspacePreflight: vi.fn(async () => ({
        ready: false,
        checks: [{ kind: "repository", cloneUrl: "https://github.com/acme/app.git", status: "failed" as const, errorCode: "cloud_workspace_repository_ref_not_found", retryable: false }],
      })),
    });
    const refused = await createWorkspace(api, form()).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(CreateRefused);
    expect((refused as CreateRefused).code).toBe("cloud_workspace_repository_ref_not_found");
    expect(calls).toEqual(["setup"]);
    expect(api.cloudWorkspaceQuote).not.toHaveBeenCalled();
    expect(api.cloudWorkspaceCreate).not.toHaveBeenCalled();
    expect(createErrorMessage("cloud_workspace_repository_ref_not_found", "https://github.com/acme/app.git")).toContain("acme/app");
  });

  it("refuses a first prompt for an agent the organization has not connected, before quoting (PRO-78)", async () => {
    const notConnected = { kind: "agent-credential", cloneUrl: null, agent: "claude", status: "failed" as const, errorCode: "cloud_workspace_agent_credential_required", retryable: false };
    const { api, calls } = fakeApi({ cloudWorkspacePreflight: vi.fn(async () => ({ ready: false, checks: [notConnected] })) });
    const refused = (await createWorkspace(api, form()).catch((e: unknown) => e)) as CreateRefused;
    expect(refused).toBeInstanceOf(CreateRefused);
    expect(refused.code).toBe("cloud_workspace_agent_credential_required");
    expect(calls).toEqual(["setup"]);
    expect(api.cloudWorkspaceQuote).not.toHaveBeenCalled();
    expect(api.cloudWorkspaceCreate).not.toHaveBeenCalled();
    const message = createErrorMessage(refused.code, refused.detail);
    // #450: the refusal is the same for no login and for one limited to managers; the text says which it can be, and where to look.
    expect(message).toBe(
      "Claude Code has no login your workspaces can use, so it can't run a first prompt: either none is connected for this organization, or the one stored is limited to workspaces only owners and admins can drive. An owner or admin can see which in Settings → Organizations → Agent logins. Or create the workspace without a prompt.",
    );
    // An owner or admin is never held back by that limit: for them it is the missing login.
    expect(createErrorMessage(refused.code, refused.detail, true)).toBe(
      "Claude Code has no working login for this organization (none is connected, or it was revoked), so it can't run a first prompt. Connect one in Settings → Organizations → Agent logins, or create the workspace without a prompt.",
    );
    expect(createErrorMessage(refused.code, refused.detail, false)).toBe(message);
    expect(message).not.toContain("web console");
    expect(mentionsAgentLogins(message)).toBe(true);
    expect(mentionsAgentLogins(createErrorMessage("cloud_workspace_quota_exceeded"))).toBe(false);

    // With no repositories the prompt alone asks the question.
    await expect(createWorkspace(api, form({ repositories: [] }))).rejects.toMatchObject({ code: "cloud_workspace_agent_credential_required" });
    expect(api.cloudWorkspacePreflight).toHaveBeenLastCalledWith([], null, "claude");
  });

  // terminalx-saas #241: a stored login its provider refused is one to sign in again, not one to connect.
  it("refuses a first prompt for an agent whose login the provider refused, saying to sign it in again", async () => {
    const refusedLogin = { kind: "agent-credential", cloneUrl: null, agent: "codex", status: "failed" as const, errorCode: "cloud_agent_credential_reauth_required", retryable: false };
    const { api, calls } = fakeApi({ cloudWorkspacePreflight: vi.fn(async () => ({ ready: false, checks: [refusedLogin] })) });
    const refused = (await createWorkspace(api, form({ agent: "codex" })).catch((e: unknown) => e)) as CreateRefused;
    expect(refused.code).toBe("cloud_agent_credential_reauth_required");
    expect(calls).toEqual(["setup"]);
    expect(api.cloudWorkspaceQuote).not.toHaveBeenCalled();
    expect(api.cloudWorkspaceCreate).not.toHaveBeenCalled();
    const owner = createErrorMessage(refused.code, refused.detail, true);
    expect(owner).toBe("Codex sign-in for this organization was revoked or expired, so it can't run a first prompt. Sign in again in Settings → Organizations → Agent logins, or create the workspace without a prompt.");
    expect(mentionsAgentLogins(owner)).toBe(true);
    expect(createErrorMessage(refused.code, refused.detail, false)).toContain("An owner or admin can sign it in again");
  });

  it("creates without a first prompt whatever the agent's login, and asks nothing about it", async () => {
    const { api, calls } = fakeApi();
    await createWorkspace(api, form({ prompt: "  " }));
    expect(api.cloudWorkspacePreflight).toHaveBeenCalledWith(expect.any(Array), null, null);
    expect(calls).toEqual(["preflight", "setup", "quote", "create"]);
    // No repositories and no prompt: nothing to check at all.
    const blank = fakeApi();
    await createWorkspace(blank.api, form({ prompt: "", repositories: [] }));
    expect(blank.api.cloudWorkspacePreflight).not.toHaveBeenCalled();
  });

  it("ignores an agent check that does not name the agent: an older API sends one on every desktop create", async () => {
    const legacy = { kind: "agent-credential", cloneUrl: null, status: "failed" as const, errorCode: "cloud_workspace_agent_credential_required", retryable: false };
    const other = { ...legacy, agent: "codex" };
    const { api, calls } = fakeApi({ cloudWorkspacePreflight: vi.fn(async () => ({ ready: false, checks: [legacy, other] })) });
    await createWorkspace(api, form());
    expect(calls).toEqual(["setup", "quote", "create"]);
  });

  it("never quotes an invalid form", async () => {
    const { api, calls } = fakeApi();
    await expect(createWorkspace(api, form({ repositories: [{ ...form().repositories[0], ref: "-evil" }] }))).rejects.toBeInstanceOf(CreateRefused);
    expect(calls).toEqual([]);
  });

  it("keeps the exact request after an unknown outcome and resends it unchanged", async () => {
    const create = vi.fn().mockRejectedValueOnce(clientError("cloud_workspace_create_outcome_unknown", true)).mockResolvedValueOnce(snapshot());
    const { api, calls } = fakeApi({ cloudWorkspaceCreate: create });
    let kept: PendingCreate | null = null;
    await expect(createWorkspace(api, form(), { onPending: (p) => (kept = p), newKey: () => "key-1" })).rejects.toMatchObject({ code: "cloud_workspace_create_outcome_unknown" });
    expect(kept).not.toBeNull();
    // The retry: no new preflight or quote, the same key and body.
    await createWorkspace(api, form({ prompt: "edited since" }), { pending: kept, onPending: (p) => (kept = p) });
    expect(calls).toEqual(["preflight", "setup", "quote"]);
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1][0]).toEqual(create.mock.calls[0][0]);
    expect(kept).toBeNull();
  });

  it("asks for a native Codex first tab only for Codex, when Settings → Experimental says so, and resends what it asked (#745)", async () => {
    let on = true;
    invoke.mockImplementation(async (command: string) => (command === "experimental_settings" ? { nativeCodex: on } : undefined));
    const launchOf = async (agent: string) => {
      const { api } = fakeApi();
      await createWorkspace(api, form({ agent, model: "" }));
      return vi.mocked(api.cloudWorkspaceCreate).mock.calls[0][0].launch;
    };
    expect(await launchOf("codex")).toEqual({ agent: "codex", model: null, effort: "high", mode: "acceptEdits", prompt: "Fix the login", nativeCodex: true });
    expect(await launchOf("claude")).not.toHaveProperty("nativeCodex");
    on = false;
    expect(await launchOf("codex")).not.toHaveProperty("nativeCodex");
    // A setting that cannot be read asks for nothing.
    invoke.mockRejectedValue(new Error("no app"));
    expect(await launchOf("codex")).not.toHaveProperty("nativeCodex");

    // Decided once: a retry resends the request it was quoted with, whatever the setting says by then.
    on = true;
    invoke.mockReset().mockImplementation(async (command: string) => (command === "experimental_settings" ? { nativeCodex: on } : undefined));
    const create = vi.fn().mockRejectedValueOnce(clientError("cloud_workspace_create_outcome_unknown", true)).mockResolvedValueOnce(snapshot());
    const { api } = fakeApi({ cloudWorkspaceCreate: create });
    let kept: PendingCreate | null = null;
    await expect(createWorkspace(api, form({ agent: "codex", model: "" }), { onPending: (p) => (kept = p) })).rejects.toMatchObject({ code: "cloud_workspace_create_outcome_unknown" });
    on = false;
    await createWorkspace(api, form({ agent: "codex", model: "" }), { pending: kept });
    expect(create.mock.calls[1][0]).toEqual(create.mock.calls[0][0]);
    expect(create.mock.calls[1][0].launch.nativeCodex).toBe(true);
    // PRO-606: default structured mode (experimentalLegacyPtyAgent: false) asks remote runtimes for native Codex too.
    invoke.mockReset().mockImplementation(async (command: string) =>
      command === "experimental_settings" ? { nativeCodex: false, experimentalLegacyPtyAgent: false } : undefined,
    );
    expect(await launchOf("codex")).toMatchObject({ agent: "codex", nativeCodex: true });
    invoke.mockReset().mockImplementation(async (command: string) =>
      command === "experimental_settings" ? { nativeCodex: false, experimentalLegacyPtyAgent: true } : undefined,
    );
    expect(await launchOf("codex")).not.toHaveProperty("nativeCodex");
    invoke.mockReset();
  });

  it("drops the request after a definite refusal such as the quota", async () => {
    const { api } = fakeApi({ cloudWorkspaceCreate: vi.fn().mockRejectedValue(clientError("cloud_workspace_quota_exceeded", false)) });
    let kept: PendingCreate | null | undefined;
    await expect(createWorkspace(api, form(), { onPending: (p) => (kept = p) })).rejects.toMatchObject({ code: "cloud_workspace_quota_exceeded" });
    expect(kept).toBeNull();
    expect(createErrorMessage("cloud_workspace_quota_exceeded")).toMatch(/limit/);
    expect(createErrorMessage("cloud_workspace_policy_denied")).toMatch(/policy/);
    expect(createErrorMessage("cloud_provisioning_paused")).toMatch(/paused/);
  });

  it("runs preflightCreate and cloudWorkspaceSetup in parallel while preserving step order and CreateRefused error precedence", async () => {
    const deferred = <T,>() => {
      let resolve!: (value: T) => void;
      let reject!: (reason: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };

    // 1. Both start concurrently: setup is already in flight before preflight resolves.
    const preflight = deferred<{ ready: boolean; checks: [] }>();
    const setup = deferred<{ defaults: { sourceId: string; locationId: string; machineClassId: string; idleSuspendMinutes: number; retentionDays: number; networkPolicy: string } }>();
    const quote = deferred<{ id: string }>();
    const settings = deferred<{ nativeCodex: boolean }>();
    const steps: string[] = [];
    invoke.mockImplementation((command: string) => (command === "experimental_settings" ? settings.promise : Promise.resolve(undefined)));
    const { api } = fakeApi({
      cloudWorkspacePreflight: vi.fn(() => preflight.promise),
      cloudWorkspaceSetup: vi.fn(() => setup.promise as never),
      cloudWorkspaceQuote: vi.fn(() => quote.promise as never),
    });

    const run = createWorkspace(api, form({ agent: "codex" }), { onStep: (step) => steps.push(step), newKey: () => "key-par" });
    expect(api.cloudWorkspacePreflight).toHaveBeenCalledTimes(1);
    expect(api.cloudWorkspaceSetup).toHaveBeenCalledTimes(1);
    expect(api.cloudWorkspaceQuote).not.toHaveBeenCalled();
    expect(steps).toEqual(["checking"]);

    // Setup finishes first, but "quoting" waits for preflight to pass.
    setup.resolve({ defaults: { sourceId: "s", locationId: "l", machineClassId: "m", idleSuspendMinutes: 10, retentionDays: 30, networkPolicy: "relay-only" } });
    await Promise.resolve();
    expect(steps).toEqual(["checking"]);
    expect(api.cloudWorkspaceQuote).not.toHaveBeenCalled();

    preflight.resolve({ ready: true, checks: [] });
    await vi.waitFor(() => expect(api.cloudWorkspaceQuote).toHaveBeenCalledTimes(1));
    expect(steps).toEqual(["checking", "quoting"]);
    // personLaunchInput runs in parallel with cloudWorkspaceQuote.
    expect(invoke).toHaveBeenCalledWith("experimental_settings");

    settings.resolve({ nativeCodex: true });
    quote.resolve({ id: "quote-par" });
    await run;
    expect(steps).toEqual(["checking", "quoting", "creating"]);
    expect(vi.mocked(api.cloudWorkspaceCreate).mock.calls[0][0].launch?.nativeCodex).toBe(true);
    invoke.mockReset();

    // 2. If setup rejects faster than preflight refuses, CreateRefused still wins and quoting never runs.
    const preflight2 = deferred<{ ready: boolean; checks: [{ kind: "agent-credential"; cloneUrl: null; agent: "claude"; status: "failed"; errorCode: "cloud_workspace_agent_credential_required"; retryable: false }] }>();
    const setup2 = deferred<never>();
    const steps2: string[] = [];
    const { api: api2 } = fakeApi({
      cloudWorkspacePreflight: vi.fn(() => preflight2.promise),
      cloudWorkspaceSetup: vi.fn(() => setup2.promise),
    });
    const run2 = createWorkspace(api2, form(), { onStep: (step) => steps2.push(step) });
    setup2.reject(new Error("setup failed first"));
    await Promise.resolve();
    preflight2.resolve({
      ready: false,
      checks: [{ kind: "agent-credential", cloneUrl: null, agent: "claude", status: "failed", errorCode: "cloud_workspace_agent_credential_required", retryable: false }],
    });
    const err2 = await run2.catch((e: unknown) => e);
    expect(err2).toBeInstanceOf(CreateRefused);
    expect((err2 as CreateRefused).code).toBe("cloud_workspace_agent_credential_required");
    expect(steps2).toEqual(["checking"]);
    expect(api2.cloudWorkspaceQuote).not.toHaveBeenCalled();

    // 3. If preflight succeeds and setup rejects, setup's error is surfaced after "quoting".
    const steps3: string[] = [];
    const setupErr = new Error("setup unavailable");
    const { api: api3 } = fakeApi({
      cloudWorkspaceSetup: vi.fn().mockRejectedValue(setupErr),
    });
    await expect(createWorkspace(api3, form(), { onStep: (step) => steps3.push(step) })).rejects.toBe(setupErr);
    expect(steps3).toEqual(["checking", "quoting"]);
    expect(api3.cloudWorkspaceQuote).not.toHaveBeenCalled();
  });
});

describe("phases", () => {
  it("uses the server's launch phase", () => {
    expect(phaseOf(snapshot({ workspace: { launch: launch("syncing-repository") } }))).toBe("syncing-repository");
    expect(phaseOf(snapshot({ workspace: { state: "ready", launch: launch("running") } }))).toBe("running");
  });

  it("places a workspace without a launch intent from its operation", () => {
    expect(phaseOf(snapshot({ operation: { stage: "creating-machine", state: "running" } }))).toBe("allocating");
    expect(phaseOf(snapshot({ operation: { stage: "bootstrapping", state: "running" } }))).toBe("booting");
    expect(phaseOf(snapshot({ operation: { stage: "connecting-relay", state: "running" } }))).toBe("authenticating-runtime");
    expect(phaseOf(snapshot({ workspace: { state: "ready" }, operation: { stage: "ready", state: "succeeded" } }))).toBe("running");
    expect(phaseOf(snapshot({ operation: { state: "canceled" } }))).toBe("canceled");
    expect(phaseOf(snapshot({ workspace: { state: "attention-required" }, operation: { state: "failed" } }))).toBe("failed");
  });

  it("explains a create the server gave up on because its machine never checked in (saas #203)", () => {
    const timedOut = failureMessage(
      snapshot({ workspace: { state: "destroyed" }, operation: { state: "failed", stage: "cleanup", errorCode: "cloud_workspace_provisioning_timeout" } }),
    );
    expect(timedOut).toBe("The workspace's machine did not finish setting up in time, so it was deleted at the provider. Create the workspace again.");
    expect(lifecycleErrorMessage("cloud_workspace_provisioning_timeout")).toBe(timedOut);
    expect(phaseOf(snapshot({ workspace: { state: "destroyed" }, operation: { state: "failed", errorCode: "cloud_workspace_provisioning_timeout" } }))).toBe("failed");
    // Other codes keep the generic text.
    expect(failureMessage(snapshot({ operation: { state: "failed", errorCode: "provider_retry_exhausted" } }))).toBe("Provisioning failed (provider_retry_exhausted).");
  });

  it("explains failures and measures the launch", () => {
    expect(failureMessage(snapshot({ workspace: { launch: launch("failed", { category: "agent-unavailable" }) } }))).toMatch(/not installed/);
    expect(failureMessage(snapshot({ workspace: { launch: launch("failed", { category: "agent-model-unavailable" }) } }))).toMatch(/Claude model is not available/);
    expect(failureMessage(snapshot({ workspace: { launch: launch("failed", { category: "runtime-interrupted" }) } }))).toMatch(/may not have been sent/);
    expect(failureMessage(snapshot({ workspace: { launch: launch("failed", { category: "repository-clone-failed" }) } }))).toMatch(/could not be cloned/);
    // Each clone failure says what failed; only a refusal by GitHub points at GitHub access.
    const cloneText = (category: string) => failureMessage(snapshot({ workspace: { launch: launch("failed", { category }) } }));
    expect(cloneText("repository-access-denied")).toMatch(/GitHub access/);
    expect(cloneText("repository-branch-not-found")).toMatch(/base branch does not exist/);
    expect(cloneText("repository-clone-timed-out")).toMatch(/took too long or stalled/);
    expect(cloneText("repository-path-occupied")).toMatch(/already in the workspace/);
    expect(cloneText("repository-empty")).toMatch(/no commits/);
    expect(cloneText("workspace-disk-full")).toMatch(/disk space/);
    for (const category of ["repository-clone-failed", "repository-branch-not-found", "repository-clone-timed-out", "repository-path-occupied", "repository-empty", "workspace-disk-full"]) {
      expect(cloneText(category)).not.toMatch(/GitHub access/);
    }
    expect(failureMessage(snapshot({ operation: { state: "failed", errorCode: "provider_retry_exhausted" } }))).toMatch(/provider_retry_exhausted/);
    const running = snapshot({ workspace: { launch: launch("running", { timings: { ...launch("running").timings, runningAt: 7400 } }) } });
    expect(launchLatency(running)).toBe(6400);
    expect(launchLatencyText(running)).toBe("Ready in 6s.");
  });

  // PRO-84: a launch that failed and was retried read "Ready in 1032.4 s".
  it("words the launch time for people, and leaves out one that spans a failed attempt and its retry", () => {
    const after = (ms: number) => snapshot({ workspace: { launch: launch("running", { timings: { ...launch("running").timings, runningAt: launch("running").timings.requestedAt + ms } }) } });
    expect(launchLatencyText(after(95_000))).toBe("Ready in 1m 35s.");
    expect(launchLatencyText(after(1_032_400))).toBeNull();
    expect(launchLatencyText(snapshot({}))).toBeNull();
  });
});

describe("a runtime that never picks up the launch intent", () => {
  const ready = (launchPatch: object = {}, operation: object = { state: "succeeded", stage: "ready", updatedAt: 5000 }) =>
    snapshot({ workspace: { state: "ready", launch: launch("authenticating-runtime", launchPatch) }, operation });

  it("says so once the workspace has been Ready for the bounded time", () => {
    const item = ready({ timings: { ...launch("x").timings, authenticatingAt: 4000 } });
    expect(phaseOf(item)).toBe("authenticating-runtime");
    expect(runtimeNotPickedUp(item, 4000 + RUNTIME_PICKUP_MS - 1)).toBeNull();
    expect(runtimeNotPickedUp(item, 4000 + RUNTIME_PICKUP_MS)).toBe(RUNTIME_PICKUP_MS);
  });

  it("measures from the create operation's success when the launch has no runtime timing", () => {
    const item = ready();
    expect(runtimeNotPickedUp(item, 5000 + RUNTIME_PICKUP_MS - 1)).toBeNull();
    expect(runtimeNotPickedUp(item, 5000 + RUNTIME_PICKUP_MS)).not.toBeNull();
  });

  it("also covers an older server that leaves the phase to the desktop", () => {
    const item = snapshot({ workspace: { state: "ready", launch: { ...launch("authenticating-runtime"), phase: undefined } }, operation: { state: "succeeded", stage: "ready", updatedAt: 5000 } });
    expect(runtimeNotPickedUp(item, 5000 + RUNTIME_PICKUP_MS)).not.toBeNull();
  });

  it("stays quiet while the workspace is not Ready, or once the runtime has claimed the intent", () => {
    const later = 10 * RUNTIME_PICKUP_MS;
    expect(runtimeNotPickedUp(snapshot({ workspace: { state: "provisioning", launch: launch("authenticating-runtime") } }), later)).toBeNull();
    expect(runtimeNotPickedUp(snapshot({ workspace: { state: "suspended", launch: launch("authenticating-runtime") } }), later)).toBeNull();
    expect(runtimeNotPickedUp(ready({ state: "claimed" }), later)).toBeNull();
    expect(runtimeNotPickedUp(snapshot({ workspace: { state: "ready", launch: launch("syncing-repository") } }), later)).toBeNull();
    expect(runtimeNotPickedUp(snapshot({ workspace: { state: "ready" }, operation: { state: "succeeded" } }), later)).toBeNull();
  });

  it("names a runtime that cannot run launch intents", () => {
    const item = snapshot({ workspace: { state: "ready", launch: launch("failed", { state: "failed", category: "runtime-unsupported" }) } });
    expect(phaseOf(item)).toBe("failed");
    expect(failureMessage(item)).toMatch(/runtime cannot start agents from a first prompt/);
    expect(failureMessage(item)).not.toMatch(/runtime-unsupported/);
  });
});


describe("launch failure evidence", () => {
  it("does not mistake a later failed lifecycle operation for a failed first task", () => {
    expect(launchFailed(snapshot({ operation: { state: "failed", action: "suspend" } }))).toBe(false);
    expect(launchFailed(snapshot({ workspace: { launch: { state: "expired", phase: "failed" } as never } }))).toBe(true);
  });

  it.each(["agent-credential-required", "agent-credential-invalid", "agent-credential-expired", "cloud_agent_credential_reauth_required", "credential-missing", "credential-invalid"])("explains %s as an agent login failure", (category) => {
    expect(failureMessage(snapshot({ workspace: { launch: { state: "failed", phase: "failed", category } as never } }))).toContain("Agent logins");
  });
});
