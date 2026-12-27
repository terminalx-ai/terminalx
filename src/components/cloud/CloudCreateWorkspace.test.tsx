import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/icons", () => new Proxy({}, { has: () => true, get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : (props: Record<string, unknown>) => <svg {...props} />) }));
vi.mock("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: import("react").ReactNode }) => children,
  WithTooltip: ({ children }: { children: import("react").ReactNode }) => children,
  Tooltip: ({ children }: { children: import("react").ReactNode }) => children,
  TooltipTrigger: ({ children }: { children: import("react").ReactNode }) => children,
  TooltipContent: () => null,
  Kbd: ({ children }: { children: import("react").ReactNode }) => <kbd data-slot="kbd">{children}</kbd>,
  KbdGroup: ({ keys }: { keys: string[] }) => <span data-slot="kbd">{keys.map((k, i) => <kbd key={i}>{k}</kbd>)}</span>,
}));
import { api, type ModelInfo } from "@/lib/api";
// First, as the app loads it: the session store reached earlier would load the
// real account module inside its mock, and the cloud catalog would keep that one.
import { CloudCreateWorkspace } from "./CloudCreateWorkspace";
import { getPrefs, setPrefs } from "@/lib/prefs";
import { refreshHarnesses } from "@/lib/sessions";
import { BypassDialog } from "@/components/session/BypassDialog";
import type { HarnessInfo } from "@/types/session";
import { openPickerSection } from "@/test/agentPicker";

/** Settings → Experimental → Native Codex, as the dialog reads it for a new tab of an agent. */
const nativeCodex = vi.hoisted(() => ({ on: false, asked: [] as string[] }));
vi.mock("@/lib/api", () => ({
  experimental: {
    nativeCodexFor: async (agent: string) => {
      nativeCodex.asked.push(agent);
      return agent === "codex" && nativeCodex.on;
    },
  },
  api: {
    cloudProviders: vi.fn(),
    cloudProviderSetCreationEnabled: vi.fn(),
    cloudWorkspaceRepositories: vi.fn(),
    cloudWorkspacePreflight: vi.fn(),
    cloudWorkspaceSetup: vi.fn(),
    cloudWorkspaceQuote: vi.fn(),
    cloudWorkspaceCreate: vi.fn(),
    cloudWorkspaceOperation: vi.fn(),
    cloudWorkspaceOperationCancel: vi.fn(),
    cloudWorkspaceResume: vi.fn(),
    listHarnesses: vi.fn(),
  },
}));
const account = vi.hoisted(() => {
  const state = { multiOrg: false, role: null as "owner" | "admin" | "member" | null };
  const snapshot = () => ({
    status: {
      state: "signed-in" as const,
      identity: { email: "a@example.com", organizationId: "org-1" },
      multiOrg: state.multiOrg,
      context: { scope: "org-1", revision: "rev-1" },
      organizations: state.role ? [{ id: "org-1", name: "Acme", role: state.role }] : undefined,
    },
    ready: true,
    busy: false,
  });
  return Object.assign(state, { snapshot });
});
vi.mock("@/lib/account", async (original) => ({
  ...(await original<typeof import("@/lib/account")>()),
  getAccount: account.snapshot,
  useAccount: account.snapshot,
}));
const catalog = vi.hoisted(() => ({ models: [] as ModelInfo[] }));
vi.mock("@/lib/models", async (original) => ({
  ...(await original<typeof import("@/lib/models")>()),
  useModels: (harness: string) => catalog.models.filter((m) => m.harness === harness),
}));

const model = (id: string, label: string, harness: string, extra: Partial<ModelInfo> = {}): ModelInfo => ({
  id, label, harness, efforts: [], defaultEffort: null, acceptsImages: true, isDefault: false, upgrade: null, description: null, ...extra,
});
const MODELS = [
  model("sonnet", "Sonnet", "claude", { alias: true, isDefault: true, efforts: ["low", "high"], defaultEffort: "high" }),
  model("opus", "Opus", "claude", { alias: true, resolved: "claude-opus-5-5", efforts: ["low", "high", "max"], defaultEffort: "high" }),
  model("haiku", "Haiku", "claude", { alias: true }),
  // Pinned on this computer: a new workspace's CLI may not run it.
  model("claude-opus-5", "Opus 5", "claude"),
  model("gpt-6-astra", "GPT-6 Astra", "codex", { isDefault: true, efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "medium" }),
  model("gpt-5.6-sol", "GPT-5.6 Sol", "codex", { efforts: ["medium", "high"], defaultEffort: "high" }),
];
// Claude Code is not installed on this computer; the workspace runs it.
const HARNESSES = [
  { id: "claude", name: "Claude Code", available: false },
  { id: "codex", name: "Codex", available: true },
] as HarnessInfo[];

const mocked = api as unknown as Record<string, ReturnType<typeof vi.fn>>;

const QUOTE = {
  id: "quote-1", currency: "USD", pricing: "estimate", activeHourlyMicros: 120_000, estimatedSuspendedMonthlyMicros: 3_000_000, expiresAt: 0,
  configuration: { machineClassLabel: "Standard", vcpu: 4, memoryMiB: 8192, locationLabel: "Frankfurt", idleSuspendMinutes: 10 },
};

/** Show the price, then create: the form creates nothing before its price is on screen. */
async function create() {
  fireEvent.click(screen.getByRole("button", { name: /Show price/ }));
  fireEvent.click(await screen.findByRole("button", { name: /Create VM/ }));
}

const timings = { requestedAt: 1000, bootingAt: null, authenticatingAt: null, syncingAt: null, startingAgentAt: null, runningAt: null, failedAt: null };
const snapshot = (phase: string, patch: { workspace?: object; operation?: object; launch?: object } = {}) => ({
  workspace: {
    id: "ws-1", orgId: "org-1", name: "app", provider: "box", state: "provisioning", accessMode: "private", createdAt: 1, updatedAt: 1, releaseDisposition: null,
    launch: {
      launchId: "launch_1", phase, state: "pending", workBranch: "terminalx/app-3f9a2c1b7d4e", agent: "claude", model: "sonnet", effort: "high", mode: "acceptEdits",
      hasPrompt: true, category: null, sessionId: null, tabId: null, timings, ...patch.launch,
    },
    ...patch.workspace,
  },
  operation: {
    id: "op-1", workspaceId: "ws-1", type: "create", action: null, state: "running", stage: "creating-machine", cancelable: true, createdAt: 1, updatedAt: 1,
    lastProviderContactAt: null, nextAttemptAt: null, retryReason: null, errorCode: null, progress: null, events: null, ...patch.operation,
  },
});

beforeEach(async () => {
  account.multiOrg = false;
  account.role = null;
  nativeCodex.on = false;
  nativeCodex.asked = [];
  localStorage.clear();
  for (const fn of Object.values(mocked)) fn.mockReset();
  catalog.models = MODELS;
  mocked.listHarnesses.mockResolvedValue(HARNESSES);
  await refreshHarnesses();
  setPrefs({ lastAgent: "claude", lastModel: {}, lastEffort: {}, lastMode: "bypassPermissions", bypassConfirmed: false });
  mocked.cloudProviders.mockResolvedValue({ providers: [{ id: "box", displayName: "Boat", availability: "available", canManage: true, connection: null, capabilities: {} }] });
  mocked.cloudWorkspaceRepositories.mockResolvedValue({
    configured: true,
    repositories: [
      { fullName: "acme/app", cloneUrl: "https://github.com/acme/app.git", defaultBranch: "main", private: true, state: "accessible", reason: null },
      { fullName: "acme/lib", cloneUrl: "https://github.com/acme/lib.git", defaultBranch: "trunk", private: false, state: "accessible", reason: null },
      { fullName: "acme/gone", cloneUrl: "https://github.com/acme/gone.git", defaultBranch: "main", private: false, state: "missing", reason: "github_repository_unavailable" },
    ],
  });
  mocked.cloudWorkspacePreflight.mockResolvedValue({ ready: true, checks: [] });
  mocked.cloudWorkspaceSetup.mockResolvedValue({ defaults: { sourceId: "s", locationId: "l", machineClassId: "m", idleSuspendMinutes: 10, retentionDays: 30, networkPolicy: "provider-public-network" } });
  mocked.cloudWorkspaceQuote.mockResolvedValue(QUOTE);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

async function selectOnyxOption(trigger: HTMLElement, optionName: string | RegExp) {
  fireEvent.click(trigger);
  fireEvent.click(await screen.findByRole("option", { name: optionName }));
}

async function fill() {
  // The bypass confirmation is the app's, mounted beside the form as AppShell mounts it.
  render(
    <>
      <CloudCreateWorkspace organizationId="org-1" onOpen={vi.fn()} />
      <BypassDialog />
    </>,
  );
  const repoPicker = await screen.findByRole("combobox", { name: "Repository" });
  await selectOnyxOption(repoPicker, "acme/app");
  await selectOnyxOption(screen.getByRole("combobox", { name: "Additional repository" }), "acme/lib");
  fireEvent.change(screen.getByLabelText("Base branch of acme/app"), { target: { value: "feature/login" } });
  fireEvent.change(screen.getByLabelText("Initial prompt"), { target: { value: "Fix the login" } });
  // Name, machine and access have good answers already, so they are folded.
  fireEvent.click(screen.getByRole("button", { name: /^Machine and access/ }));
  fireEvent.click(screen.getByRole("radio", { name: "Organization" }));
}

/** Open one of the shared launch pickers by its title and choose an item. */
async function choose(picker: string, name: string | RegExp, role: "menuitem" | "menuitemradio" = "menuitemradio") {
  // Agent, model, effort and account are sections of the one shared picker (P8); the permission mode and project keep their own menus.
  if (picker === "Agent" || picker === "Model" || picker === "Effort") {
    fireEvent.click(within(await openPickerSection(picker)).getByRole(role, { name }));
    return;
  }
  fireEvent.click(screen.getByTitle(picker));
  fireEvent.click(await screen.findByRole(role, { name }));
}

const pill = (title: string) => screen.getByTitle(title).textContent;

/** The launch intent of the one workspace created. */
async function createdLaunch() {
  await create();
  await screen.findByTestId("cloud-create-progress");
  expect(mocked.cloudWorkspaceCreate).toHaveBeenCalledTimes(1);
  return mocked.cloudWorkspaceCreate.mock.calls[0][0].launch;
}

describe("CloudCreateWorkspace", () => {
  it("lists the organization's repositories and creates with branches, prompt, agent settings and visibility", async () => {
    mocked.cloudWorkspaceCreate.mockResolvedValue(snapshot("allocating"));
    await fill();
    // Open the additional repository picker to verify inaccessible repos stay disabled.
    fireEvent.click(screen.getByRole("combobox", { name: "Additional repository" }));
    expect((await screen.findByRole("option", { name: /acme\/gone/ })).getAttribute("aria-disabled")).toBe("true");
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "Escape" });
    expect((screen.getByLabelText("VM name") as HTMLInputElement).value).toBe("app");
    const branchInput = screen.getByLabelText("Base branch of acme/lib") as HTMLInputElement;
    expect(branchInput.placeholder).toBe("trunk");
    expect(branchInput.className).toContain("text-xs");
    expect(branchInput.className).not.toContain("text-sm");
    expect(document.querySelectorAll("select")).toHaveLength(0);
    await create();

    await screen.findByTestId("cloud-create-progress");
    expect(mocked.cloudWorkspacePreflight).toHaveBeenCalledWith([
      { cloneUrl: "https://github.com/acme/app.git", ref: "feature/login" },
      { cloneUrl: "https://github.com/acme/lib.git", ref: null },
    ], null, "claude");
    expect(mocked.cloudWorkspaceQuote).toHaveBeenCalledWith(expect.objectContaining({ provider: "box", sourceId: "s" }), null);
    const input = mocked.cloudWorkspaceCreate.mock.calls[0][0];
    expect(input).toMatchObject({
      name: "app",
      quoteId: "quote-1",
      accessMode: "organization",
      repositories: [
        { cloneUrl: "https://github.com/acme/app.git", ref: "feature/login" },
        { cloneUrl: "https://github.com/acme/lib.git", ref: null },
      ],
      launch: { agent: "claude", model: "sonnet", effort: "high", mode: "bypassPermissions", prompt: "Fix the login" },
    });
    expect(input.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
    expect(screen.getByText("terminalx/app-3f9a2c1b7d4e")).toBeTruthy();
  });

  it("shows the price before anything is created, and asks for it again after a change", async () => {
    mocked.cloudWorkspaceCreate.mockResolvedValue(snapshot("allocating"));
    await fill();
    expect(screen.queryByRole("button", { name: /Create VM/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Show price/ }));
    const price = await screen.findByTestId("cloud-create-quote-price");
    expect(price.textContent).toBe("$0.12 an hour while it runs (estimate), about $3.00 a month while stopped. It stops itself after 10 idle minutes.");
    expect(screen.getByTestId("cloud-create-quote").textContent).toContain("Boat · Standard (4 vCPU, 8 GB) · Frankfurt");
    expect(mocked.cloudWorkspaceCreate).not.toHaveBeenCalled();
    // A change to the form: the price shown is no longer this form's.
    fireEvent.change(screen.getByLabelText("Initial prompt"), { target: { value: "Fix the logout" } });
    expect(screen.queryByTestId("cloud-create-quote")).toBeNull();
    await create();
    await screen.findByTestId("cloud-create-progress");
    expect(mocked.cloudWorkspaceCreate).toHaveBeenCalledTimes(1);
    expect(mocked.cloudWorkspaceCreate.mock.calls[0][0].launch.prompt).toBe("Fix the logout");
  });

  it("offers Stop when idle from the provider's windows, quotes with the one chosen, and says Never keeps it running (PRO-410)", async () => {
    const setup = { defaults: { sourceId: "s", locationId: "l", machineClassId: "m", idleSuspendMinutes: 15, retentionDays: 30, networkPolicy: "provider-public-network" }, allowedIdleSuspendMinutes: [5, 10, 15, 30, 60, 0], maxIdleSuspendMinutes: null };
    mocked.cloudWorkspaceSetup.mockResolvedValue(setup);
    mocked.cloudWorkspaceQuote.mockResolvedValue({ ...QUOTE, configuration: { ...QUOTE.configuration, idleSuspendMinutes: 0 } });
    await fill();
    const select = await screen.findByTestId("cloud-create-idle");
    // The provider's default first, the windows shortest first, Never last.
    expect(select.getAttribute("data-value")).toBe("15");
    expect(screen.queryByTestId("cloud-create-idle-cap")).toBeNull();
    fireEvent.click(select);
    const options = await screen.findAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual(["5 minutes", "10 minutes", "15 minutes", "30 minutes", "1 hour", "Never"]);
    fireEvent.click(screen.getByRole("option", { name: "Never" }));
    fireEvent.click(screen.getByRole("button", { name: /Show price/ }));
    const price = await screen.findByTestId("cloud-create-quote-price");
    expect(mocked.cloudWorkspaceQuote).toHaveBeenCalledWith(expect.objectContaining({ provider: "box", idleSuspendMinutes: 0 }), null);
    expect(price.textContent).toBe("$0.12 an hour while it runs (estimate), about $3.00 a month while stopped. It keeps running until you stop it.");
  });

  it("leaves Never out and explains the organization's idle cap (PRO-410)", async () => {
    mocked.cloudWorkspaceSetup.mockResolvedValue({
      defaults: { sourceId: "s", locationId: "l", machineClassId: "m", idleSuspendMinutes: 10, retentionDays: 30, networkPolicy: "provider-public-network" },
      allowedIdleSuspendMinutes: [5, 10],
      maxIdleSuspendMinutes: 12,
    });
    await fill();
    const select = await screen.findByTestId("cloud-create-idle");
    fireEvent.click(select);
    const options = await screen.findAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual(["5 minutes", "10 minutes"]);
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "Escape" });
    expect(screen.getByTestId("cloud-create-idle-cap").textContent).toBe("Your organization stops idle VMs after at most 12 minutes, so Never is not offered.");
    fireEvent.click(screen.getByRole("button", { name: /Show price/ }));
    await screen.findByTestId("cloud-create-quote-price");
    expect(mocked.cloudWorkspaceQuote).toHaveBeenCalledWith(expect.objectContaining({ idleSuspendMinutes: 10 }), null);
  });

  it("refuses an invalid base branch before anything is quoted", async () => {
    await fill();
    fireEvent.change(screen.getByLabelText("Base branch of acme/app"), { target: { value: "bad..branch" } });
    expect(screen.getByText("Not a valid branch name.")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Show price/ })).toHaveProperty("disabled", true);
    expect(mocked.cloudWorkspaceQuote).not.toHaveBeenCalled();
  });

  it("shows quota and policy refusals in words, without a retry", async () => {
    mocked.cloudWorkspaceCreate.mockRejectedValue({ code: "cloud_workspace_quota_exceeded", retryWithSameIdempotencyKey: false });
    await fill();
    await create();
    const alert = await screen.findByTestId("cloud-create-error");
    expect(alert.textContent).toMatch(/VM limit/);
    expect(screen.queryByRole("button", { name: /Retry/ })).toBeNull();
  });

  it("retries an unconfirmed create with the same key and request", async () => {
    mocked.cloudWorkspaceCreate
      .mockRejectedValueOnce({ code: "cloud_workspace_create_outcome_unknown", retryWithSameIdempotencyKey: true })
      .mockResolvedValueOnce(snapshot("booting"));
    await fill();
    await create();
    fireEvent.click(await screen.findByRole("button", { name: /Retry/ }));
    await screen.findByTestId("cloud-create-progress");
    expect(mocked.cloudWorkspaceCreate).toHaveBeenCalledTimes(2);
    expect(mocked.cloudWorkspaceCreate.mock.calls[1][0]).toEqual(mocked.cloudWorkspaceCreate.mock.calls[0][0]);
    expect(mocked.cloudWorkspaceQuote).toHaveBeenCalledTimes(1);
  });

  it("follows the phases to running and opens the session", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const onOpen = vi.fn();
    mocked.cloudWorkspaceCreate.mockResolvedValue(snapshot("allocating"));
    mocked.cloudWorkspaceOperation
      .mockResolvedValueOnce(snapshot("syncing-repository", { operation: { state: "succeeded", stage: "ready", cancelable: false }, workspace: { state: "ready" } }))
      .mockResolvedValueOnce(
        snapshot("running", { operation: { state: "succeeded", stage: "ready", cancelable: false }, workspace: { state: "ready" }, launch: { state: "started", tabId: "tab-1", timings: { ...timings, runningAt: 7400 } } }),
      );
    render(<CloudCreateWorkspace organizationId="org-1" onOpen={onOpen} />);
    await selectOnyxOption(await screen.findByRole("combobox", { name: "Repository" }), "acme/app");
    await create();
    const progress = await screen.findByTestId("cloud-create-progress");
    expect(progress.dataset.phase).toBe("allocating");
    await act(async () => void (await vi.advanceTimersByTimeAsync(600)));
    await waitFor(() => expect(progress.dataset.phase).toBe("syncing-repository"));
    expect(screen.getByText("Allocating").closest("li")?.dataset.state).toBe("done");
    expect(screen.getByText("Syncing repository").closest("li")?.dataset.state).toBe("current");
    await act(async () => void (await vi.advanceTimersByTimeAsync(600)));
    await waitFor(() => expect(progress.dataset.phase).toBe("running"));
    expect(screen.getByText(/Ready in 6s\./)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open session" }));
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ workspace: expect.objectContaining({ id: "ws-1" }) }));
    // Settled: polling stops.
    await act(async () => void (await vi.advanceTimersByTimeAsync(6000)));
    expect(mocked.cloudWorkspaceOperation).toHaveBeenCalledTimes(2);
  });

  it("cancels during the build", async () => {
    mocked.cloudWorkspaceCreate.mockResolvedValue(snapshot("booting", { operation: { stage: "bootstrapping" } }));
    mocked.cloudWorkspaceOperationCancel.mockResolvedValue(
      snapshot("canceled", { operation: { state: "canceled", stage: "cleanup", cancelable: false }, launch: { state: "canceled" } }),
    );
    await fill();
    await create();
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.getByTestId("cloud-create-progress").dataset.phase).toBe("canceled"));
    expect(mocked.cloudWorkspaceOperationCancel).toHaveBeenCalledWith("op-1", null);
    expect(screen.getByText(/first prompt was not sent/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
  });

  it("names the workspace's organization when polling, cancelling and retrying on a multi-org server (CS-18)", async () => {
    account.multiOrg = true;
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mocked.cloudWorkspaceCreate.mockResolvedValue(snapshot("booting", { operation: { stage: "bootstrapping" } }));
    mocked.cloudWorkspaceOperation.mockResolvedValue(snapshot("booting", { operation: { stage: "bootstrapping" } }));
    mocked.cloudWorkspaceOperationCancel.mockResolvedValue(
      snapshot("failed", { workspace: { state: "attention-required" }, operation: { state: "failed", stage: "connecting-relay", cancelable: false, errorCode: "provider_retry_exhausted" } }),
    );
    mocked.cloudWorkspaceResume.mockResolvedValue(snapshot("allocating", { operation: { id: "op-2", stage: "queued", state: "queued", cancelable: false } }));
    await fill();
    await create();
    await screen.findByRole("button", { name: "Cancel" });
    await act(async () => void (await vi.advanceTimersByTimeAsync(2100)));
    expect(mocked.cloudWorkspaceOperation).toHaveBeenCalledWith("op-1", "org-1");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(mocked.cloudWorkspaceOperationCancel).toHaveBeenCalledWith("op-1", "org-1"));
    fireEvent.click(await screen.findByRole("button", { name: /Retry/ }));
    await waitFor(() => expect(mocked.cloudWorkspaceResume).toHaveBeenCalledWith("ws-1", "org-1"));
    vi.useRealTimers();
  });

  it("retries a failed create by resuming the same workspace", async () => {
    mocked.cloudWorkspaceCreate.mockResolvedValue(
      snapshot("failed", { workspace: { state: "attention-required" }, operation: { state: "failed", stage: "connecting-relay", cancelable: false, errorCode: "provider_retry_exhausted" } }),
    );
    mocked.cloudWorkspaceResume.mockResolvedValue(snapshot("allocating", { operation: { id: "op-2", stage: "queued", state: "queued", cancelable: false } }));
    await fill();
    await create();
    expect((await screen.findByText(/Provisioning failed/)).textContent).toMatch(/provider_retry_exhausted/);
    fireEvent.click(screen.getByRole("button", { name: /Retry/ }));
    await waitFor(() => expect(screen.getByTestId("cloud-create-progress").dataset.phase).toBe("allocating"));
    expect(mocked.cloudWorkspaceResume).toHaveBeenCalledWith("ws-1", null);
    expect(mocked.cloudWorkspaceCreate).toHaveBeenCalledTimes(1);
  });

  it("says when a Ready workspace's runtime never picks up the first task, and still opens the session", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(100_000);
    const onOpen = vi.fn();
    const onProgress = vi.fn();
    const stuck = snapshot("authenticating-runtime", {
      workspace: { state: "ready" },
      operation: { state: "succeeded", stage: "ready", cancelable: false, updatedAt: 100_000 },
    });
    mocked.cloudWorkspaceCreate.mockResolvedValue(stuck);
    mocked.cloudWorkspaceOperation.mockResolvedValue(stuck);
    render(<CloudCreateWorkspace organizationId="org-1" onOpen={onOpen} onProgress={onProgress} />);
    await selectOnyxOption(await screen.findByRole("combobox", { name: "Repository" }), "acme/app");
    await create();
    const progress = await screen.findByTestId("cloud-create-progress");
    expect(progress.dataset.phase).toBe("authenticating-runtime");
    expect(onProgress).toHaveBeenCalledWith(stuck);
    expect(screen.queryByTestId("cloud-create-not-picked-up")).toBeNull();
    // Ready, so the session can be opened before the agent runs.
    fireEvent.click(screen.getByRole("button", { name: "Open session" }));
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ workspace: expect.objectContaining({ id: "ws-1", state: "ready" }) }));
    await act(async () => void (await vi.advanceTimersByTimeAsync(2 * 60 * 1000 + 2100)));
    expect((await screen.findByTestId("cloud-create-not-picked-up")).textContent).toMatch(/has not picked up the first task/);
    expect(screen.getByRole("button", { name: "Open session" })).toBeTruthy();
    // Each poll reaches the list too.
    expect(onProgress.mock.calls.length).toBeGreaterThan(2);
  });

  it("names a runtime that cannot start agents from a first prompt", async () => {
    mocked.cloudWorkspaceCreate.mockResolvedValue(
      snapshot("failed", { workspace: { state: "ready" }, operation: { state: "succeeded", stage: "ready", cancelable: false }, launch: { state: "failed", category: "runtime-unsupported" } }),
    );
    await fill();
    await create();
    expect(await screen.findByText(/runtime cannot start agents from a first prompt/)).toBeTruthy();
    expect(screen.queryByText(/runtime-unsupported/)).toBeNull();
  });
});

// PRO-372: an organization created at login.terminalx.ai whose compute provider was connected there.
describe("CloudCreateWorkspace in an organization whose provider was connected in the web console", () => {
  /** The provider list the server answers once the console's connect has made the connection. */
  const boat = (availability: "available" | "disabled-for-create", canManage = true) => ({
    id: "box",
    displayName: "Boat",
    availability,
    canManage,
    connection: canManage ? { state: "connected", connectedAt: 1_700_000_000_000, lastValidatedAt: 1_700_000_000_000, credentialFingerprint: "sha256:3f9a2c1b" } : null,
    capabilities: {},
  });

  it("uses that provider the first time it opens, and creates without a visit to Settings", async () => {
    mocked.cloudProviders.mockResolvedValue({ providers: [boat("available")] });
    mocked.cloudWorkspaceCreate.mockResolvedValue(snapshot("allocating"));
    await fill();
    expect(screen.queryByTestId("cloud-create-no-provider")).toBeNull();
    expect(screen.queryByText(/Connect a compute provider/)).toBeNull();
    await create();
    await screen.findByTestId("cloud-create-progress");
    expect(mocked.cloudWorkspaceQuote).toHaveBeenCalledWith(expect.objectContaining({ provider: "box" }), null);
    expect(mocked.cloudWorkspaceCreate).toHaveBeenCalledTimes(1);
  });

  it("says its new machines are paused, not that none is connected, and allows them in the form", async () => {
    mocked.cloudProviders.mockResolvedValueOnce({ providers: [boat("disabled-for-create")] }).mockResolvedValue({ providers: [boat("available")] });
    mocked.cloudProviderSetCreationEnabled.mockResolvedValue(boat("available"));
    mocked.cloudWorkspaceCreate.mockResolvedValue(snapshot("allocating"));
    await fill();
    const shortfall = screen.getByTestId("cloud-create-no-provider");
    expect(shortfall.textContent).toContain("Boat is connected, but new machines are paused for this organization.");
    expect(shortfall.textContent).not.toMatch(/Connect a compute provider/);
    fireEvent.click(within(shortfall).getByRole("button", { name: "Allow new machines" }));
    await waitFor(() => expect(screen.queryByTestId("cloud-create-no-provider")).toBeNull());
    expect(mocked.cloudProviderSetCreationEnabled).toHaveBeenCalledWith("box", "rev-1", true);
    await create();
    await screen.findByTestId("cloud-create-progress");
    expect(mocked.cloudWorkspaceQuote).toHaveBeenCalledWith(expect.objectContaining({ provider: "box" }), null);
  });

  it("keeps the form as it was and says why when allowing them is refused", async () => {
    mocked.cloudProviders.mockResolvedValue({ providers: [boat("disabled-for-create")] });
    mocked.cloudProviderSetCreationEnabled.mockRejectedValue({ code: "organization_admin_required" });
    await fill();
    fireEvent.click(screen.getByRole("button", { name: "Allow new machines" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Only an organization owner or administrator can manage this connection.");
    expect(screen.getByTestId("cloud-create-no-provider").textContent).toContain("new machines are paused");
  });

  it("says so when the server still does not offer the provider after new machines are allowed", async () => {
    mocked.cloudProviders.mockResolvedValue({ providers: [boat("disabled-for-create")] });
    mocked.cloudProviderSetCreationEnabled.mockResolvedValue(boat("disabled-for-create"));
    await fill();
    fireEvent.click(screen.getByRole("button", { name: "Allow new machines" }));
    expect((await screen.findByRole("alert")).textContent).toBe("New machines are allowed for this organization, but Boat isn't offered for new VMs right now. Try again later.");
    expect(mocked.cloudProviderSetCreationEnabled).toHaveBeenCalledWith("box", "rev-1", true);
  });

  it("tells a member that an owner or admin allows them, with nothing to press", async () => {
    account.role = "member";
    mocked.cloudProviders.mockResolvedValue({ providers: [boat("disabled-for-create", false)] });
    await fill();
    const shortfall = screen.getByTestId("cloud-create-no-provider");
    expect(shortfall.textContent).toBe(
      "Boat is connected, but new machines are paused for this organization. An owner or admin can allow them in Settings → Organizations, under Cloud compute.",
    );
    expect(within(shortfall).queryByRole("button")).toBeNull();
  });

  it("tells a member with no provider connected who connects one", async () => {
    account.role = "member";
    mocked.cloudProviders.mockResolvedValue({ providers: [{ ...boat("available", false), availability: "not-connected" }] });
    await fill();
    expect(screen.getByTestId("cloud-create-no-provider").textContent).toBe(
      "No compute provider is connected for this organization. An owner or admin connects one in Settings → Organizations, under Cloud compute.",
    );
  });
});

describe("CloudCreateWorkspace repository list", () => {
  it("says the list failed to load instead of claiming none are selected, and retries", async () => {
    mocked.cloudWorkspaceRepositories.mockRejectedValueOnce({ code: "cloud_workspace_unavailable" });
    render(<CloudCreateWorkspace organizationId="org-1" onOpen={vi.fn()} />);
    const alert = await screen.findByText(/could not be loaded/);
    expect(alert.textContent).toContain("cloud_workspace_unavailable");
    expect(screen.queryByText(/No repositories are selected/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByRole("combobox", { name: "Repository" });
  });

  it("forgets an unconfirmed create older than a day, prompt included", async () => {
    const { loadPending, setPendingCreateUser } = await import("@/lib/cloudCreate");
    setPendingCreateUser("a@example.com");
    const key = "terminalx.cloudCreate.pending.a%40example%2Ecom.org-1";
    localStorage.setItem(key, JSON.stringify({ idempotencyKey: "k", createdAt: Date.now() - 25 * 3600 * 1000, request: { name: "old", launch: { prompt: "secret plan" } } }));
    expect(loadPending("org-1")).toBeNull();
    expect(localStorage.getItem(key)).toBeNull();
    setPendingCreateUser(null);
  });
});

describe("CloudCreateWorkspace launch settings", () => {
  beforeEach(() => mocked.cloudWorkspaceCreate.mockResolvedValue(snapshot("allocating")));

  it("starts from what New Session would launch with, in the shared pickers, and saves nothing it picks", async () => {
    setPrefs({ lastAgent: "codex", lastModel: { codex: "gpt-5.6-sol" }, lastEffort: { codex: "medium" }, lastMode: "manual" });
    await fill();
    const launch = screen.getByTestId("cloud-create-launch");
    // This computer's saved Codex model may not run there: nothing is chosen until the reader picks (#1580).
    expect(["Agent", "Model", "Permissions"].map((title) => within(launch).getByTitle(title).textContent)).toEqual(["Codex", "Agent default", "Ask every time"]);
    // No copy of the pickers is left on the form.
    for (const name of ["Agent", "Model", "Effort", "Permission mode"]) expect(screen.queryByRole("combobox", { name })).toBeNull();
    await choose("Model", "GPT-5.6 Sol");
    expect(pill("Effort")).toBe("Medium");
    await choose("Effort", "High");
    expect(await createdLaunch()).toMatchObject({ agent: "codex", model: "gpt-5.6-sol", effort: "high", mode: "manual" });
    expect(mocked.cloudWorkspacePreflight).toHaveBeenCalledWith(expect.any(Array), null, "codex");
    expect(getPrefs()).toMatchObject({ lastAgent: "codex", lastModel: { codex: "gpt-5.6-sol" }, lastEffort: { codex: "medium" }, lastMode: "manual" });
  });

  it("asks for a native Codex first tab when Settings → Experimental → Native Codex is on and the agent is Codex (#745)", async () => {
    nativeCodex.on = true;
    setPrefs({ lastAgent: "codex", lastModel: { codex: "gpt-5.6-sol" }, lastEffort: { codex: "medium" }, lastMode: "bypassPermissions" });
    await fill();
    expect(await createdLaunch()).toMatchObject({ agent: "codex", prompt: "Fix the login", nativeCodex: true });
    expect(nativeCodex.asked).toEqual(["codex"]);
  });

  it("asks for nothing more for another agent, or with Native Codex off (#745)", async () => {
    nativeCodex.on = true;
    await fill();
    expect(await createdLaunch()).not.toHaveProperty("nativeCodex");
    cleanup();
    mocked.cloudWorkspaceCreate.mockClear();
    nativeCodex.on = false;
    setPrefs({ lastAgent: "codex", lastModel: { codex: "gpt-5.6-sol" }, lastEffort: { codex: "medium" }, lastMode: "bypassPermissions" });
    await fill();
    expect(await createdLaunch()).toMatchObject({ agent: "codex" });
    expect(mocked.cloudWorkspaceCreate.mock.calls[0][0].launch).not.toHaveProperty("nativeCodex");
  });

  it("offers the agents New Session offers for a cloud project, installed on this computer or not", async () => {
    await fill();
    const agents = within(await openPickerSection("Agent")).getAllByRole("menuitem");
    // Each agent's row names it beside its logo; the one chosen now says so.
    expect(agents.map((item) => item.querySelector("[data-agent-id] + span")?.textContent)).toEqual(HARNESSES.map((h) => h.name));
    // The agent runs on the workspace, so one missing here is still offered.
    expect(agents.map((item) => item.getAttribute("aria-disabled"))).toEqual([null, null]);
  });

  it("sends no Codex model or effort it was not given here, so the workspace runs its own default (#1580)", async () => {
    setPrefs({ lastAgent: "codex", lastModel: { codex: "gpt-5.6-sol" }, lastEffort: { codex: "high" } });
    await fill();
    expect(pill("Model")).toBe("Agent default");
    // This computer's list is still there to pick from.
    const offered = within(await openPickerSection("Model")).getAllByRole("menuitemradio");
    expect(offered.map((item) => item.firstChild?.textContent)).toContain("GPT-5.6 Sol");
    expect(offered.every((item) => item.getAttribute("aria-checked") === "false")).toBe(true);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    const launch = await createdLaunch();
    expect(launch).toMatchObject({ agent: "codex" });
    expect(launch.model ?? "").toBe("");
    expect(launch.effort ?? "").toBe("");
  });

  it("offers the cloud's aliases, never a version pinned on this computer", async () => {
    await fill();
    expect(pill("Model")).toBe("Sonnet");
    const offered = within(await openPickerSection("Model")).getAllByRole("menuitemradio");
    expect(offered.map((item) => item.firstChild?.textContent)).toEqual(["Sonnet", "Opus", "Haiku"]);
  });

  it("switches agent to that agent's saved model and effort, and never keeps an effort a model does not take", async () => {
    setPrefs({ lastModel: { codex: "gpt-5.6-sol" }, lastEffort: { codex: "high" } });
    await fill();
    expect([pill("Agent"), pill("Model"), pill("Effort")]).toEqual(["Claude Code", "Sonnet", "High"]);

    await choose("Agent", "Codex", "menuitem");
    // The saved Codex model is this computer's: the workspace's own default until one is picked (#1580).
    expect(pill("Model")).toBe("Agent default");
    expect(screen.queryByTitle("Effort")).toBeNull();
    // GPT-6 Astra takes High too, so it stays.
    await choose("Model", "GPT-6 Astra");
    expect(pill("Effort")).toBe("High");

    await choose("Agent", "Claude Code", "menuitem");
    await choose("Model", /^Opus/);
    await choose("Effort", "Max");
    // Sonnet has no Max: its own default, not the one picked for Opus.
    await choose("Model", /^Sonnet/);
    expect(pill("Effort")).toBe("High");
    await choose("Model", /^Haiku/);
    expect(screen.queryByTitle("Effort")).toBeNull();

    expect(await createdLaunch()).toMatchObject({ agent: "claude", model: "haiku", effort: null, mode: "bypassPermissions" });
    expect(getPrefs()).toMatchObject({ lastAgent: "claude", lastModel: { codex: "gpt-5.6-sol" }, lastEffort: { codex: "high" } });
  });

  it("asks before bypass as New Session does, and keeps the answer to this workspace", async () => {
    setPrefs({ lastMode: "manual" });
    await fill();
    expect(pill("Permissions")).toBe("Ask every time");

    await choose("Permissions", /^Full access/);
    const dialog = await screen.findByRole("dialog", { name: "Let Claude Code run without asking?" });
    // Nothing changes until it is agreed to.
    expect(pill("Permissions")).toBe("Ask every time");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(pill("Permissions")).toBe("Ask every time");

    await choose("Permissions", /^Full access/);
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Full access" }));
    await waitFor(() => expect(pill("Permissions")).toBe("Full access"));

    expect((await createdLaunch()).mode).toBe("bypassPermissions");
    expect(getPrefs().lastMode).toBe("manual");
  });

  it("takes bypass at once after the reader said not to ask again", async () => {
    setPrefs({ lastMode: "manual", bypassConfirmed: true });
    await fill();
    await choose("Permissions", /^Full access/);
    expect(pill("Permissions")).toBe("Full access");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect((await createdLaunch()).mode).toBe("bypassPermissions");
  });
});

describe("CloudCreateWorkspace providers that fail to load (3.7)", () => {
  it("says cloud workspaces are unavailable, retries providers and failed repositories on Try again, and uses flex-auto so macOS WKWebView never collapses the form inside an h-fit dialog", async () => {
    mocked.cloudProviders.mockRejectedValueOnce({ code: "cloud_unreachable" });
    mocked.cloudWorkspaceRepositories.mockRejectedValueOnce({ code: "cloud_unreachable" });
    render(<CloudCreateWorkspace organizationId="org-1" onOpen={vi.fn()} />);
    const form = screen.getByTestId("cloud-create-form");
    const scrollArea = document.querySelector("[data-dialog-scroll-area]") as HTMLElement;
    expect(form.className).toContain("flex-auto");
    expect(form.className).not.toContain("flex-1");
    expect(scrollArea.className).toContain("flex-auto");
    expect(scrollArea.className).not.toContain("flex-1");
    const alert = (await screen.findByText(/Cloud VMs are unavailable/)).closest("[role=alert]") as HTMLElement;
    expect(alert.textContent).toContain("cloud_unreachable");
    const providersBefore = mocked.cloudProviders.mock.calls.length;
    const reposBefore = mocked.cloudWorkspaceRepositories.mock.calls.length;
    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(mocked.cloudProviders.mock.calls.length).toBeGreaterThan(providersBefore));
    await waitFor(() => expect(mocked.cloudWorkspaceRepositories.mock.calls.length).toBeGreaterThan(reposBefore));
    await waitFor(() => expect(screen.queryByText(/Cloud VMs are unavailable/)).toBeNull());
  });

  it("threads organizationId into setup, repositories, quote and create on multi-org servers and keeps footer pinned", async () => {
    account.multiOrg = true;
    mocked.cloudWorkspaceCreate.mockResolvedValue(snapshot("allocating"));
    await fill();
    expect(mocked.cloudWorkspaceRepositories).toHaveBeenCalledWith("org-1");
    expect(mocked.cloudWorkspaceSetup).toHaveBeenCalledWith("box", "org-1");
    const scrollArea = document.querySelector("[data-dialog-scroll-area]");
    const footer = screen.getByTestId("cloud-create-footer");
    expect(scrollArea).toBeTruthy();
    expect(scrollArea!.contains(footer)).toBe(false);
    await create();
    await screen.findByTestId("cloud-create-progress");
    expect(mocked.cloudWorkspaceQuote).toHaveBeenCalledWith(expect.objectContaining({ provider: "box" }), "org-1");
    expect(mocked.cloudWorkspaceCreate).toHaveBeenCalledWith(expect.any(Object), "org-1");
  });
});
