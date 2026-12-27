import "@testing-library/dom";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkspaceRpcError, type PtyHandlers, type PtyInfo, type RuntimeAgentsReport, type WorkspaceConnectionState, type WorkspaceRpcClient } from "@terminalx/portable/workspace";
import type { RuntimeResources } from "@terminalx/portable/workspaceGit";
import type { MachineProjectNode, MachineSessionRow } from "@/lib/machineCatalog";
import type { MachineConnectionState, MachineUpdateStatus, PairedMachine } from "@/types/machines";
import { pairedMachine } from "./machineFixtures.test-utils";

// The connection store, this Mac's updater and the xterm, as the page reads
// them; a machine's workspace client stands in with what its runtime answers.
const mocks = vi.hoisted(() => ({
  store: { ready: true, machines: [] as unknown[], states: {} as Record<string, unknown>, connections: {} as Record<string, unknown>, attachErrors: {}, error: null },
  invoke: vi.fn(async (_command: string, _args?: unknown): Promise<unknown> => null),
  refreshPairedMachines: vi.fn(async () => undefined),
  openUrl: vi.fn(async (_url: string) => undefined),
  qr: vi.fn(async () => "data:image/png;base64,mockqr"),
  handlers: new Map<string, ((event: { payload: unknown }) => void)[]>(),
  instances: new Map<string, unknown>(),
  // The machine's catalog entry as `useMachineProjects` gives it: its projects and their sessions.
  catalog: { entry: undefined as unknown, projects: [] as unknown[], sessions: [] as unknown[] },
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.2.33" }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, handler: (event: { payload: unknown }) => void) => {
    mocks.handlers.set(name, [...(mocks.handlers.get(name) ?? []), handler]);
    return () => {
      mocks.handlers.set(
        name,
        (mocks.handlers.get(name) ?? []).filter((item) => item !== handler),
      );
    };
  }),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: mocks.openUrl }));
vi.mock("qrcode", () => ({ default: { toDataURL: mocks.qr } }));
vi.mock("@/lib/machineConnections", () => ({
  getMachineConnections: () => mocks.store,
  useMachineConnections: () => mocks.store,
  refreshPairedMachines: mocks.refreshPairedMachines,
  machineConnection: (store: typeof mocks.store, machineId: string) => ({
    machine: (store.machines as PairedMachine[]).find((machine) => machine.machineId === machineId) ?? null,
    state: store.states[machineId] ?? { state: "idle" },
    connection: store.connections[machineId] ?? null,
    attachError: null,
  }),
}));
vi.mock("@/lib/machineCatalog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/machineCatalog")>()),
  useMachineProjects: () => mocks.catalog,
}));
vi.mock("@/lib/updates", () => ({
  checkForUpdate: vi.fn(),
  installUpdate: vi.fn(),
  getUpdateState: () => ({ kind: "idle" }),
  subscribeUpdate: () => () => undefined,
  useUpdate: () => ({ state: { kind: "idle" }, noticeDismissed: false }),
}));
// No xterm in jsdom: a terminal records what it was given.
const fakeTerminal = () => ({
  el: document.createElement("div"),
  term: { cols: 100, rows: 14, written: [] as Uint8Array[], write(bytes: Uint8Array | string, done?: () => void) { if (typeof bytes !== "string") this.written.push(bytes); done?.(); }, onData: vi.fn(), onResize: vi.fn(), resize: vi.fn(), dispose: vi.fn() },
  fit: {},
});
vi.mock("@/components/terminal/TerminalView", () => ({
  TerminalView: ({ id }: { id: string }) => <div data-testid="xterm">{id}</div>,
  createTerminal: () => fakeTerminal(),
}));
vi.mock("@/lib/terminal", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/terminal")>()),
  getInstance: (id: string, create: () => unknown) => {
    if (!mocks.instances.has(id)) mocks.instances.set(id, create());
    return mocks.instances.get(id);
  },
  peekInstance: (id: string) => mocks.instances.get(id),
  disposeInstance: (id: string) => void mocks.instances.delete(id),
}));

const { MachinePage } = await import("./MachinePage");
const { isLoopbackOnlyPairingOffer } = await import("./MachinePairPhone");
const { resetMachineUpdateForTests } = await import("@/lib/machineUpdate");
const { resetMachineAgentSetupForTests } = await import("@/lib/machineAgentSetup");

const ALL = ["pty/1", "pty/2", "fs/1", "git/1", "session/1", "session/2", "session/3", "session-status/1", "session-repository/1", "lifecycle/1", "agents/1", "agent-pty/1", "composer/1", "composer/2", "composer/3", "composer/4", "ports/1", "cleanup/1", "workspace/1", "workspace/2", "pipeline/1", "pipeline/2", "agent-commands/1", "machine/1", "machine/2", "machine/3", "machine/4", "machine/5", "machine/6", "machine/7", "machine/8", "machine/9", "machine/10", "automations/1"];
const OLDER = ALL.filter((capability) => capability !== "machine/4");
const LIVE: MachineConnectionState = { state: "relay", route: { kind: "relay", endpoint: null }, since: 1, rttMs: 20 };
const GB = 1_000_000_000;
const DEV = pairedMachine({ machineId: "cs1uhCLEB_ttCYaQ", name: "dev-server", os: { family: "linux", version: "24.04" }, version: "0.2.33", hasWindow: false, pairedAt: Date.parse("2026-11-12T10:00:00Z") });

const CURRENT: RuntimeAgentsReport = {
  agents: [
    { id: "claude", name: "Claude Code", caps: {}, models: [], modes: [], defaultMode: "", version: "2.4.1", signIn: "signedIn", signInCheckedAt: 1 },
    { id: "codex", name: "Codex", caps: {}, models: [], modes: [], defaultMode: "", version: "0.62.0", signIn: "signedOut", signInCheckedAt: 1 },
  ],
  missing: [{ id: "gemini", name: "Gemini CLI", installable: true }],
};
const SIGNED_IN: RuntimeAgentsReport = { ...CURRENT, agents: CURRENT.agents.map((agent) => ({ ...agent, signIn: "signedIn" as const })) };
const RESOURCES: RuntimeResources = {
  v: 1,
  memory: { totalBytes: 16 * GB, availableBytes: 6.8 * GB },
  storage: { totalBytes: 500 * GB, availableBytes: 212 * GB, totalInodes: 0, availableInodes: 0 },
  cpu: { cores: 8, usage: 0.38 },
  observedAt: 1,
};

function updateStatus(): MachineUpdateStatus {
  return { method: "installer", current: "0.2.33", available: null, checkedAt: 1, blockers: [], otherComputers: [], kept: [], progress: { phase: "idle" }, auto: null, waits: null, atWork: [] };
}

function setupPty(ptyId: string): PtyInfo {
  return { ptyId, number: 0, epoch: "e1", pid: 7, cwd: "/home/dev", cols: 100, rows: 14, createdAt: 1, offset: 0, exited: false, exitCode: null, control: "you", setup: { harness: "codex", step: "login" } };
}

/** A machine's client: connected with `capabilities`, answering the page's calls. */
function fakeClient({ capabilities = ALL, reports = [CURRENT], resources = RESOURCES as RuntimeResources | null } = {}) {
  const connection: WorkspaceConnectionState = { state: "connected", runtimeGeneration: 0, runtimeVersion: "0.2.33", capabilities, authority: "manage", link: 1 };
  const attached: { ptyId: string; handlers: PtyHandlers }[] = [];
  let read = 0;
  return {
    connection,
    attached,
    onState: (listener: (state: WorkspaceConnectionState) => void) => {
      listener(connection);
      return () => undefined;
    },
    hasCapability: (capability: string) => capabilities.includes(capability),
    machineUpdateStatus: vi.fn(async () => updateStatus()),
    updateMachine: vi.fn(async () => updateStatus()),
    onMachineUpdate: vi.fn(() => () => undefined),
    runtimeAgentsReport: vi.fn(async (_options?: { refresh?: boolean }) => reports[Math.min(read++, reports.length - 1)]),
    // The new-session form's reading, refreshed after a sign-in check.
    listRuntimeAgents: vi.fn(async () => reports[Math.min(read, reports.length) - 1]?.agents ?? []),
    call: vi.fn(async (method: string, _params?: Record<string, unknown>): Promise<unknown> => {
      if (method === "lifecycle.resources" && resources) return resources;
      throw new WorkspaceRpcError("method_not_found", "no such method", method);
    }),
    startAgentSetup: vi.fn(async (params: { harness: string; step: string; cols: number; rows: number }): Promise<PtyInfo> => setupPty(`setup-${params.harness}`)),
    agentSetupRunning: vi.fn(async (_harness: string) => null as { ptyId: string; step: "install" | "login" } | null),
    attachPty: vi.fn(async (ptyId: string, handlers: PtyHandlers) => {
      attached.push({ ptyId, handlers });
      return { cursor: () => undefined, detach: vi.fn() };
    }),
    killPty: vi.fn(async () => undefined),
    write: vi.fn(async () => undefined),
    resizePty: vi.fn(async (_ptyId: string, cols: number, rows: number) => ({ cols, rows })),
  };
}
type FakeClient = ReturnType<typeof fakeClient>;

function attach(machine: PairedMachine, client: FakeClient | null, state: MachineConnectionState = LIVE) {
  mocks.store.machines = [machine];
  mocks.store.states = { [machine.machineId]: state };
  mocks.store.connections = client ? { [machine.machineId]: { client: client as unknown as WorkspaceRpcClient } } : {};
}

const agentRow = (id: string) => screen.getAllByTestId("machine-agent").find((row) => row.getAttribute("data-agent") === id)!;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.instances.clear();
  mocks.handlers.clear();
  mocks.openUrl.mockClear();
  mocks.catalog = { entry: undefined, projects: [], sessions: [] };
  mocks.invoke.mockImplementation(async () => null);
  resetMachineUpdateForTests();
  resetMachineAgentSetupForTests();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("the machine page header (21.10)", () => {
  it("adds the key's fingerprint to the meta line, and renames the machine", async () => {
    attach(DEV, fakeClient());
    mocks.invoke.mockImplementation(async (command: string) => (command === "machines_rename" ? { ...DEV, name: "build-box" } : null));
    render(<MachinePage machineId={DEV.machineId} onBack={() => undefined} />);
    const meta = screen.getByTestId("machine-page-meta");
    expect(meta.textContent).toMatch(/^Linux 24\.04 · .*fingerprint [0-9A-F]{4}·[0-9A-F]{4} · paired .+$/);
    // Mono only for the fingerprint itself.
    expect(within(meta).getByText(/^[0-9A-F]{4}·[0-9A-F]{4}$/).className).toContain("font-mono");
    fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Machine name" }), { target: { value: "build-box" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("machines_rename", { machineId: DEV.machineId, name: "build-box" }));
    await waitFor(() => expect(mocks.refreshPairedMachines).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "Machine name" })).toBeNull());
  });
});

describe("the machine's agents (21.10)", () => {
  it("shows a signed-in agent, one to sign in, and one to install", async () => {
    attach(DEV, fakeClient());
    render(<MachinePage machineId={DEV.machineId} onBack={() => undefined} />);
    await screen.findAllByTestId("machine-agent");
    const claude = agentRow("claude");
    expect(within(claude).getByText("Claude Code")).toBeTruthy();
    expect(within(claude).getByTestId("machine-agent-line").textContent).toBe("2.4.1 · sessions here use this server’s sign-in");
    expect(within(claude).getByTestId("machine-agent-signed-in").textContent).toContain("Signed in");
    expect(within(claude).queryByRole("button")).toBeNull();

    const codex = agentRow("codex");
    expect(within(codex).getByTestId("machine-agent-line").textContent).toBe("Installed · not signed in");
    expect(within(codex).getByRole("button", { name: "Sign in to Codex on dev-server" })).toBeTruthy();

    const gemini = agentRow("gemini");
    expect(within(gemini).getByTestId("machine-agent-line").textContent).toBe("Not installed");
    expect(within(gemini).getByRole("button", { name: "Install Gemini CLI on dev-server" })).toBeTruthy();
  });

  it("shows an older runtime's agents without a state, an error or a button", async () => {
    const client = fakeClient({ capabilities: OLDER, reports: [{ agents: [{ id: "codex", name: "Codex", caps: {}, models: [], modes: [], defaultMode: "" }], missing: null }] });
    attach(DEV, client);
    render(<MachinePage machineId={DEV.machineId} onBack={() => undefined} />);
    const codex = await screen.findByTestId("machine-agent");
    expect(within(codex).getByTestId("machine-agent-line").textContent).toBe("Installed");
    expect(within(codex).queryByRole("button")).toBeNull();
    expect(within(codex).queryByText("Signed in")).toBeNull();
    expect(within(screen.getByTestId("machine-agents")).queryByRole("alert")).toBeNull();
    // No machine/4: no run there is asked about either.
    expect(client.agentSetupRunning).not.toHaveBeenCalled();
  });

  it("offers neither Sign in nor Install on a machine without machine/4", async () => {
    attach(DEV, fakeClient({ capabilities: OLDER }));
    render(<MachinePage machineId={DEV.machineId} onBack={() => undefined} />);
    await screen.findAllByTestId("machine-agent");
    expect(within(agentRow("codex")).queryByRole("button")).toBeNull();
    expect(within(agentRow("gemini")).queryByRole("button")).toBeNull();
  });
});

describe("Sign in and Install on the machine (machine/4)", () => {
  it("runs the sign-in in a terminal on the machine, under its row, then reads the agents again", async () => {
    const client = fakeClient({ reports: [CURRENT, SIGNED_IN] });
    attach(DEV, client);
    render(<MachinePage machineId={DEV.machineId} onBack={() => undefined} />);
    await screen.findAllByTestId("machine-agent");
    fireEvent.click(screen.getByRole("button", { name: "Sign in to Codex on dev-server" }));
    // Only the agent and the step are named: nothing of this Mac is sent.
    await waitFor(() => expect(client.startAgentSetup).toHaveBeenCalledWith({ harness: "codex", step: "login", cols: 100, rows: 14 }));
    await waitFor(() => expect(client.attachPty).toHaveBeenCalledWith("setup-codex", expect.anything()));
    const codex = agentRow("codex");
    expect(within(codex).getByTestId("machine-agent-setup").getAttribute("data-phase")).toBe("running");
    expect(within(codex).getByTestId("machine-agent-setup-terminal")).toBeTruthy();
    expect(within(codex).getByTestId("xterm").textContent).toBe(`machine-setup:${DEV.machineId}:setup-codex`);

    // Output reaches its terminal; what is typed goes to the machine's terminal.
    act(() => client.attached[0].handlers.onData(new TextEncoder().encode("Open https://auth.openai.com/device"), 0, false));
    const instance = mocks.instances.get(`machine-setup:${DEV.machineId}:setup-codex`) as ReturnType<typeof fakeTerminal>;
    expect(instance.term.written).toHaveLength(1);
    const typed = instance.term.onData.mock.calls[0][0] as (data: string) => void;
    typed("ABCD-1234\r");
    expect(client.write).toHaveBeenCalledWith("setup-codex", "ABCD-1234\r");

    // It exits 0: the page asks again, with refresh, and says what the probe says.
    await act(async () => client.attached[0].handlers.onExit?.(0));
    await waitFor(() => expect(client.runtimeAgentsReport).toHaveBeenLastCalledWith({ refresh: true }));
    await waitFor(() => expect(within(agentRow("codex")).getByTestId("machine-agent-signed-in")).toBeTruthy());
    expect(within(agentRow("codex")).queryByTestId("machine-agent-setup")).toBeNull();
  });

  it("says why a sign-in failed from its exit code, and keeps its output", async () => {
    const client = fakeClient({ reports: [CURRENT, CURRENT] });
    attach(DEV, client);
    render(<MachinePage machineId={DEV.machineId} onBack={() => undefined} />);
    await screen.findAllByTestId("machine-agent");
    fireEvent.click(screen.getByRole("button", { name: "Sign in to Codex on dev-server" }));
    await waitFor(() => expect(client.attached).toHaveLength(1));
    await act(async () => client.attached[0].handlers.onExit?.(74));
    const alert = await within(agentRow("codex")).findByRole("alert");
    expect(alert.textContent).toContain("Sign-in did not finish.");
    expect(within(agentRow("codex")).getByTestId("machine-agent-setup-terminal")).toBeTruthy();
    fireEvent.click(within(alert).getByRole("button", { name: "Hide output" }));
    expect(within(agentRow("codex")).queryByTestId("machine-agent-setup")).toBeNull();
  });

  it("does not take a 0 exit as signed in when the probe still says signed out", async () => {
    const client = fakeClient({ reports: [CURRENT, CURRENT] });
    attach(DEV, client);
    render(<MachinePage machineId={DEV.machineId} onBack={() => undefined} />);
    await screen.findAllByTestId("machine-agent");
    fireEvent.click(screen.getByRole("button", { name: "Sign in to Codex on dev-server" }));
    await waitFor(() => expect(client.attached).toHaveLength(1));
    await act(async () => client.attached[0].handlers.onExit?.(0));
    expect((await within(agentRow("codex")).findByRole("alert")).textContent).toContain("Sign-in did not finish.");
  });

  it("says an install could not reach the provider", async () => {
    const client = fakeClient({ reports: [CURRENT, CURRENT] });
    attach(DEV, client);
    render(<MachinePage machineId={DEV.machineId} onBack={() => undefined} />);
    await screen.findAllByTestId("machine-agent");
    fireEvent.click(screen.getByRole("button", { name: "Install Gemini CLI on dev-server" }));
    await waitFor(() => expect(client.startAgentSetup).toHaveBeenCalledWith({ harness: "gemini", step: "install", cols: 100, rows: 14 }));
    await waitFor(() => expect(client.attached).toHaveLength(1));
    await act(async () => client.attached[0].handlers.onExit?.(71));
    expect((await within(agentRow("gemini")).findByRole("alert")).textContent).toContain("dev-server could not reach the provider.");
  });

  it("follows the run another computer started, when the machine says it is busy with one", async () => {
    const client = fakeClient();
    client.startAgentSetup.mockRejectedValueOnce(new WorkspaceRpcError("setup_busy", "Codex is being set up already", "machine.agentSetup", { ptyId: "setup-elsewhere", step: "login" }));
    attach(DEV, client);
    render(<MachinePage machineId={DEV.machineId} onBack={() => undefined} />);
    await screen.findAllByTestId("machine-agent");
    fireEvent.click(screen.getByRole("button", { name: "Sign in to Codex on dev-server" }));
    await waitFor(() => expect(client.attachPty).toHaveBeenCalledWith("setup-elsewhere", expect.anything()));
    expect(within(agentRow("codex")).getByTestId("machine-agent-setup").getAttribute("data-phase")).toBe("running");
  });

  it("shows the refusal's message when the machine's own window runs the step", async () => {
    const client = fakeClient();
    client.startAgentSetup.mockRejectedValueOnce(new WorkspaceRpcError("setup_busy", "Codex is being signed in from dev-server's own window.", "machine.agentSetup"));
    attach(DEV, client);
    render(<MachinePage machineId={DEV.machineId} onBack={() => undefined} />);
    await screen.findAllByTestId("machine-agent");
    fireEvent.click(screen.getByRole("button", { name: "Sign in to Codex on dev-server" }));
    expect((await within(agentRow("codex")).findByRole("alert")).textContent).toContain("Codex is being signed in from dev-server's own window.");
    expect(client.attachPty).not.toHaveBeenCalled();
  });

  it("follows a step already running there when the page opens, and Cancel ends it", async () => {
    const client = fakeClient();
    client.agentSetupRunning.mockImplementation(async (harness: string) => (harness === "codex" ? { ptyId: "setup-running", step: "login" as const } : null));
    attach(DEV, client);
    render(<MachinePage machineId={DEV.machineId} onBack={() => undefined} />);
    await waitFor(() => expect(client.attachPty).toHaveBeenCalledWith("setup-running", expect.anything()));
    fireEvent.click(await within(agentRow("codex")).findByRole("button", { name: "Cancel Codex setup" }));
    expect(client.killPty).toHaveBeenCalledWith("setup-running");
    expect(within(agentRow("codex")).queryByTestId("machine-agent-setup")).toBeNull();
  });
});

describe("the machine's resources (21.10)", () => {
  it("shows cores, CPU, memory and disk", async () => {
    attach(DEV, fakeClient());
    render(<MachinePage machineId={DEV.machineId} onBack={() => undefined} />);
    expect((await screen.findByTestId("machine-resources-summary")).textContent).toBe("8 cores · updated just now");
    const meters = screen.getAllByTestId("machine-resource");
    expect(meters.map((meter) => meter.getAttribute("data-resource"))).toEqual(["cpu", "memory", "disk"]);
    expect(meters[0].textContent).toBe("CPU38%");
    expect(meters[1].textContent).toBe("Memory9.2 of 16 GB");
    expect(meters[2].textContent).toBe("Disk212 GB free");
    expect(screen.getAllByRole("meter")).toHaveLength(3);
  });

  it("leaves CPU out when the runtime does not report it", async () => {
    attach(DEV, fakeClient({ resources: { ...RESOURCES, cpu: undefined } }));
    render(<MachinePage machineId={DEV.machineId} onBack={() => undefined} />);
    expect((await screen.findByTestId("machine-resources-summary")).textContent).toBe("updated just now");
    expect(screen.getAllByTestId("machine-resource").map((meter) => meter.getAttribute("data-resource"))).toEqual(["memory", "disk"]);
  });

  it("says so, quietly, when the runtime reports no resources", async () => {
    attach(DEV, fakeClient({ resources: null }));
    render(<MachinePage machineId={DEV.machineId} onBack={() => undefined} />);
    expect(await within(screen.getByTestId("machine-resources")).findByText("dev-server runs a TerminalX that does not report its resources.")).toBeTruthy();
  });

  it("asks again every 5 seconds while the page is open, and stops when it closes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const client = fakeClient();
    attach(DEV, client);
    const view = render(<MachinePage machineId={DEV.machineId} onBack={() => undefined} />);
    const reads = () => client.call.mock.calls.filter(([method]) => method === "lifecycle.resources").length;
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(reads()).toBe(1);
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(reads()).toBe(2);
    view.unmount();
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(reads()).toBe(2);
  });
});

describe("the machine's projects (21.10, PRO-351)", () => {
  const project = (name: string) => ({ projectId: `${name}`.replace(/[^A-Za-z0-9]/g, "").padEnd(16, "0"), name, path: `/home/paresh/code/${name}`, kind: "git", defaultBranch: "main", archived: false });
  const node = (name: string, sessions: number): MachineProjectNode => {
    const p = project(name);
    return {
      key: `machine:${DEV.machineId}:${p.projectId}` as MachineProjectNode["key"],
      machineId: DEV.machineId,
      project: p,
      sessions: Array.from({ length: sessions }, (_, index) => ({ projectId: p.projectId, sessionId: `s${index}` }) as unknown as MachineSessionRow),
    };
  };
  const live = () => {
    mocks.catalog = { entry: { source: "live" }, projects: [node("tx-review-lab", 2), node("terminalx-server", 0)], sessions: [] };
  };

  it("lists them first, before Agents and Resources, each with its folder and sessions, with Add a project", async () => {
    live();
    attach(DEV, fakeClient());
    render(<MachinePage machineId={DEV.machineId} onBack={() => undefined} />);
    const section = screen.getByTestId("machine-projects-section");
    const order = [...screen.getByTestId("machine-page").querySelectorAll("section")].map((el) => el.getAttribute("aria-label"));
    expect(order.slice(0, 3)).toEqual(["Projects", "Agents", "Resources"]);
    const rows = within(section).getAllByTestId("machine-page-project");
    expect(rows.map((row) => within(row).getByTestId("machine-project-sessions").textContent)).toEqual(["2 sessions", "No sessions"]);
    expect(within(rows[0]).getByTestId("machine-project-path").textContent).toBe("/home/paresh/code/tx-review-lab");
    expect(within(section).getByRole("button", { name: "Add a project" })).toBeTruthy();
    expect(within(section).getByRole("button", { name: "More for tx-review-lab on dev-server" })).toBeTruthy();
  });

  it("lists them with no Add or menus on a machine without machine/6", async () => {
    live();
    attach(DEV, fakeClient({ capabilities: ALL.filter((capability) => capability !== "machine/6") }));
    render(<MachinePage machineId={DEV.machineId} onBack={() => undefined} />);
    const section = screen.getByTestId("machine-projects-section");
    expect(within(section).getAllByTestId("machine-page-project")).toHaveLength(2);
    expect(within(section).queryByRole("button")).toBeNull();
  });

  it("waits for the machine before listing them", () => {
    attach(DEV, fakeClient());
    render(<MachinePage machineId={DEV.machineId} onBack={() => undefined} />);
    expect(within(screen.getByTestId("machine-projects-section")).getByText("Reading its projects…")).toBeTruthy();
  });
});

describe("Remove this machine (21.10)", () => {
  it("asks first, removes it through machines_remove, and goes back to the list", async () => {
    attach(DEV, fakeClient());
    mocks.invoke.mockImplementation(async (command: string) => (command === "machines_remove" ? true : null));
    const onBack = vi.fn();
    render(<MachinePage machineId={DEV.machineId} onBack={onBack} />);
    const row = screen.getByTestId("machine-remove");
    expect(row.textContent).toContain("This computer stops operating dev-server and forgets its credential. Sessions on the server stay there.");
    fireEvent.click(within(row).getByRole("button", { name: "Remove" }));
    const dialog = await screen.findByTestId("remove-machine");
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("machines_remove", { machineId: DEV.machineId }));
    await waitFor(() => expect(onBack).toHaveBeenCalled());
  });
});

describe("SSH loopback hosting and Mobile & Anywhere Access", () => {
  const SSH_VM = pairedMachine({
    machineId: "sshVmMachineId16",
    name: "gpu-cloud-vm",
    os: { family: "linux", version: "24.04" },
    version: "0.2.52",
    hasWindow: false,
    pairedAt: Date.parse("2026-11-12T10:00:00Z"),
    ssh: {
      target: "ubuntu@203.0.113.10",
      sshPort: 22,
      identityFile: "~/.ssh/id_ed25519",
      remotePort: 6768,
      configPath: null,
    },
  });

  function emitEvent(name: string, payload: unknown) {
    for (const handler of mocks.handlers.get(name) ?? []) handler({ payload });
  }

  it("offers Loopback (SSH tunnel) in MachinePageHosting with zero-public-ports explanation and omits Anywhere Access on non-SSH machines", async () => {
    const client = fakeClient();
    client.call.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "lifecycle.resources") return RESOURCES;
      if (method === "machine.describe") {
        return {
          listen: {
            choice: "loopback",
            chosen: true,
            addresses: ["127.0.0.1:6768"],
            allowPublic: false,
            askPublic: false,
            refusedPublicAt: null,
          },
          runsAs: { user: "ubuntu", root: false, passwordlessSudo: false },
        };
      }
      if (method === "machine.setListen") {
        return {
          listen: {
            choice: params?.listen ?? "loopback",
            chosen: true,
            addresses: ["127.0.0.1:6768"],
            allowPublic: false,
            askPublic: false,
            refusedPublicAt: null,
          },
        };
      }
      throw new WorkspaceRpcError("method_not_found", "no such method", method);
    });
    attach(DEV, client);
    render(<MachinePage machineId={DEV.machineId} onBack={() => undefined} />);

    // Signing it in from here needs SSH, so that card is not there; pairing a phone has its own.
    expect(screen.queryByTestId("machine-anywhere-access")).toBeNull();

    // Hosting shows Loopback (SSH tunnel) with zero public ports explanation
    const hosting = await screen.findByTestId("machine-hosting");
    expect(hosting.dataset.listen).toBe("loopback");
    expect(screen.getByTestId("machine-hosting-listening").textContent).toContain("Zero public ports");
    const radioGroup = within(hosting).getByRole("radiogroup", { name: "Where dev-server listens" });
    const loopbackRadio = within(radioGroup).getByRole("radio", { name: "Loopback (SSH tunnel)" });
    expect(loopbackRadio).toBeTruthy();
    fireEvent.click(within(radioGroup).getByRole("radio", { name: "Relay only" }));
    await waitFor(() => expect(client.call).toHaveBeenCalledWith("machine.setListen", { listen: "relay", allowPublic: false }));
  });

  it("runs 1-click Enable Relay & Anywhere Access and Pair Phone (QR) modal on SSH-backed machines", async () => {
    const directSsh: MachineConnectionState = {
      state: "direct",
      route: { kind: "lan", endpoint: "ws://127.0.0.1:52000/machine/1" },
      since: 1,
      rttMs: 15,
    };
    attach(SSH_VM, fakeClient(), directSsh);
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "ssh_remote_account_login") {
        return {
          loginId: "login-42",
          alreadyAuthenticated: false,
          verificationUri: "https://terminalx.ai/activate",
          verificationUriComplete: "https://terminalx.ai/activate?code=ABCD-EFGH",
          userCode: "ABCD-EFGH",
          expiresIn: 600,
          account: null,
        };
      }
      if (command === "ssh_start_phone_pair") {
        return {
          sessionId: "phone-sess-7",
          code: "PAIRCODE7",
          link: "terminalx://pair?code=PAIRCODE7",
          expiresAt: Date.now() + 300_000,
        };
      }
      if (command === "ssh_approve_phone_pair") {
        return { sessionId: "phone-sess-7", approved: true, status: "approved", message: null };
      }
      return null;
    });

    render(<MachinePage machineId={SSH_VM.machineId} onBack={() => undefined} />);

    // Meta line reflects SSH tunnel route
    expect(screen.getByTestId("machine-page-meta").textContent).toContain("SSH tunnel");

    const section = screen.getByTestId("machine-anywhere-access");
    // 1. Enable Relay & Anywhere Access
    fireEvent.click(within(section).getByTestId("ssh-enable-relay-button"));
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("ssh_remote_account_login", {
        request: expect.objectContaining({
          target: "ubuntu@203.0.113.10",
          remotePort: 6768,
          machineId: SSH_VM.machineId,
        }),
      }),
    );
    expect(await within(section).findByTestId("ssh-remote-login-user-code")).toBeTruthy();
    expect(within(section).getByTestId("ssh-remote-login-user-code").textContent).toBe("ABCD-EFGH");
    expect(mocks.openUrl).toHaveBeenCalledWith("https://terminalx.ai/activate?code=ABCD-EFGH");

    // Emitting authenticated status transitions badge and refreshes paired machines
    act(() =>
      emitEvent("ssh_remote_login_status", {
        loginId: "login-42",
        status: "authenticated",
        account: "dev@terminalx.ai",
      }),
    );
    await waitFor(() =>
      expect(within(section).getByTestId("ssh-relay-enabled-badge").textContent).toContain("dev@terminalx.ai"),
    );
    expect(mocks.refreshPairedMachines).toHaveBeenCalled();

    // 2. Pair Phone (QR) modal
    fireEvent.click(within(section).getByTestId("ssh-pair-phone-button"));
    const modal = await screen.findByTestId("ssh-pair-phone-modal");
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("ssh_start_phone_pair", {
        request: expect.objectContaining({
          target: "ubuntu@203.0.113.10",
          machineId: SSH_VM.machineId,
        }),
      }),
    );
    expect(await within(modal).findByTestId("ssh-phone-qr-box")).toBeTruthy();
    expect(within(modal).getByRole("button", { name: "Copy pairing link" }).title).toBe("terminalx://pair?code=PAIRCODE7");

    // Incoming phone scan emits pending fingerprint -> user clicks Allow
    act(() =>
      emitEvent("ssh_phone_pair_event", {
        sessionId: "phone-sess-7",
        event: "pending",
        fingerprint: "CEF4·2468·FE26·9E4B",
        deviceName: "iPhone 16 Pro",
      }),
    );
    expect(within(await within(modal).findByTestId("ssh-phone-pair-fingerprint")).getByLabelText("Fingerprint CEF4·2468·FE26·9E4B")).toBeTruthy();
    expect(modal.textContent).toContain("iPhone 16 Pro");

    fireEvent.click(within(modal).getByTestId("ssh-phone-pair-allow"));
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("ssh_approve_phone_pair", {
        request: { sessionId: "phone-sess-7", approve: true },
      }),
    );
    expect(await within(modal).findByTestId("ssh-phone-pair-approved")).toBeTruthy();
  });

  function encodeOffer(payload: Record<string, unknown>): { code: string; link: string } {
    const code = btoa(JSON.stringify(payload)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
    return { code, link: `terminalx://pair?code=${code}` };
  }

  it("detects loopback-only phone pairing offers and distinguishes Relay or direct endpoints", () => {
    expect(isLoopbackOnlyPairingOffer(encodeOffer({ v: 2, endpoint: "ws://127.0.0.1:0" }))).toBe(true);
    expect(isLoopbackOnlyPairingOffer(encodeOffer({ v: 2, endpoint: "ws://localhost:6768" }))).toBe(true);
    expect(isLoopbackOnlyPairingOffer(encodeOffer({ v: 2, endpoint: "ws://[::1]:6768" }))).toBe(true);
    expect(
      isLoopbackOnlyPairingOffer(
        encodeOffer({
          v: 2,
          endpoint: "ws://127.0.0.1:0",
          relay: { v: 1, directorUrl: "https://relay.terminalx.ai", cellUrl: "https://cell.terminalx.ai" },
        }),
      ),
    ).toBe(false);
    expect(
      isLoopbackOnlyPairingOffer(
        encodeOffer({
          v: 2,
          endpoint: "ws://127.0.0.1:0",
          directEndpoints: ["ws://100.64.0.12:6768"],
        }),
      ),
    ).toBe(false);
    expect(isLoopbackOnlyPairingOffer({ code: "PAIRCODE7", link: "terminalx://pair?code=PAIRCODE7" })).toBe(false);
  });

  it("shows a calm Relay callout for loopback-only SSH phone QR offers, allows inline Relay enablement, and refreshes QR once authenticated", async () => {
    const directSsh: MachineConnectionState = {
      state: "direct",
      route: { kind: "lan", endpoint: "ws://127.0.0.1:52000/machine/1" },
      since: 1,
      rttMs: 15,
    };
    const loopbackOffer = encodeOffer({
      v: 2,
      endpoint: "ws://127.0.0.1:0",
      deviceToken: "tok-1",
      publicKeyB64: "pk-1",
      pairedDeviceId: "dev-1",
      scope: "driver",
      identityMode: "authenticate",
    });
    const relayOffer = encodeOffer({
      v: 2,
      endpoint: "ws://127.0.0.1:0",
      deviceToken: "tok-2",
      publicKeyB64: "pk-2",
      pairedDeviceId: "dev-2",
      scope: "driver",
      identityMode: "authenticate",
      relay: {
        v: 1,
        directorUrl: "https://relay.terminalx.ai",
        cellUrl: "https://cell-1.terminalx.ai",
      },
    });
    let pairCalls = 0;

    attach(SSH_VM, fakeClient(), directSsh);
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "ssh_start_phone_pair") {
        pairCalls++;
        const offer = pairCalls === 1 ? loopbackOffer : relayOffer;
        return {
          sessionId: `phone-sess-${pairCalls}`,
          code: offer.code,
          link: offer.link,
          expiresAt: Date.now() + 300_000,
        };
      }
      if (command === "ssh_remote_account_login") {
        return {
          loginId: "login-99",
          alreadyAuthenticated: false,
          verificationUri: "https://terminalx.ai/activate",
          verificationUriComplete: "https://terminalx.ai/activate?code=WXYZ-1234",
          userCode: "WXYZ-1234",
          expiresIn: 600,
          account: null,
        };
      }
      return null;
    });

    render(<MachinePage machineId={SSH_VM.machineId} onBack={() => undefined} />);

    // Open Pair Phone (QR) before Relay is enabled
    fireEvent.click(within(screen.getByTestId("machine-anywhere-access")).getByTestId("ssh-pair-phone-button"));
    const modal = await screen.findByTestId("ssh-pair-phone-modal");
    const callout = await within(modal).findByTestId("ssh-phone-loopback-callout");
    expect(callout.textContent).toContain("It answers only over SSH.");
    expect(callout.textContent).toContain("your phone reaches it from anywhere through the encrypted relay.");
    expect(within(modal).queryByTestId("ssh-phone-qr-box")).toBeNull();

    // Secondary toggle reveals loopback QR anyway and allows returning to Relay setup
    fireEvent.click(within(modal).getByTestId("ssh-phone-show-loopback-toggle"));
    expect(await within(modal).findByTestId("ssh-phone-qr-box")).toBeTruthy();
    fireEvent.click(within(modal).getByRole("button", { name: "Back to signing it in" }));
    expect(await within(modal).findByTestId("ssh-phone-loopback-callout")).toBeTruthy();

    // Trigger Relay & Anywhere Access inline from inside the Phone QR modal
    fireEvent.click(within(modal).getByTestId("ssh-phone-enable-relay-button"));
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("ssh_remote_account_login", {
        request: expect.objectContaining({
          target: "ubuntu@203.0.113.10",
          machineId: SSH_VM.machineId,
        }),
      }),
    );
    expect((await within(modal).findByTestId("ssh-phone-relay-user-code")).textContent).toBe("WXYZ-1234");

    // Once authenticated, the phone QR session automatically refreshes and renders the Relay-enabled QR code
    act(() =>
      emitEvent("ssh_remote_login_status", {
        loginId: "login-99",
        status: "authenticated",
        account: "dev@terminalx.ai",
      }),
    );
    await waitFor(() => expect(pairCalls).toBe(2));
    expect(await within(modal).findByTestId("ssh-phone-qr-box")).toBeTruthy();
    expect(within(modal).queryByTestId("ssh-phone-loopback-callout")).toBeNull();
    expect(within(modal).getByRole("button", { name: "Copy pairing link" }).title).toBe(relayOffer.link);
  });
});

describe("Pairing a phone with a server paired by code (machine/11)", () => {
  const PHONES = [...ALL.filter((name) => name !== "machine/11"), "machine/11"];
  const LINK = "terminalx://pair?code=PAIRCODE9";
  const FINGERPRINT = "7F3A·91C2·4E08·B6D1";
  const OFFER = { codeId: "code-9", link: LINK, expiresAt: Date.now() + 300_000 };
  const calls = (command: string) => mocks.invoke.mock.calls.filter(([name]) => name === command).map(([, args]) => args);

  function serve(answers: Record<string, () => unknown>) {
    mocks.invoke.mockImplementation(async (command: string) => (answers[command] ? answers[command]() : command === "machine_phones" ? { phones: [] } : null));
  }

  function attachServer(capabilities: string[], machine = DEV) {
    const client = fakeClient({ capabilities });
    attach(machine, client);
    mocks.store.connections = { [machine.machineId]: { client, connectionId: () => "machine-1" } };
    return client;
  }

  it("shows the server's QR and the fingerprint, and lets the app itself ask, once", async () => {
    let scanned = false;
    let answer = (_allowed: boolean) => undefined as void;
    serve({
      machine_phone_code: () => OFFER,
      machine_phone_status: () => (scanned ? { state: "asking", requestId: "ask-1", fingerprint: FINGERPRINT } : { state: "waiting" }),
      machine_phone_decide: () => new Promise<boolean>((resolve) => (answer = resolve)),
    });
    const client = attachServer(PHONES);
    render(<MachinePage machineId={DEV.machineId} onBack={() => undefined} />);
    // Nothing happens before the person presses.
    expect(calls("machine_phone_code")).toEqual([]);
    fireEvent.click(within(screen.getByTestId("machine-phone-access")).getByTestId("ssh-pair-phone-button"));
    await waitFor(() => expect(mocks.qr).toHaveBeenCalledWith(LINK, expect.anything()));
    expect(calls("machine_phone_decide")).toEqual([]);
    scanned = true;
    expect(within(await screen.findByTestId("ssh-phone-pair-fingerprint", {}, { timeout: 3000 })).getByLabelText(`Fingerprint ${FINGERPRINT}`)).toBeTruthy();
    // The question is the app's own: the page has no Allow of its own.
    expect(screen.getByTestId("machine-phone-asked")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
    await waitFor(() => expect(calls("machine_phone_decide")).toEqual([{ connectionId: "machine-1", codeId: "code-9" }]));
    await act(async () => answer(true));
    await screen.findByTestId("ssh-phone-pair-approved");
    expect(calls("machine_phone_decide")).toHaveLength(1);
    // Never through the client that commands and agents share.
    expect(client.call.mock.calls.filter(([method]) => method.startsWith("machine.phone"))).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(calls("machine_phone_end")).toEqual([]);
  });

  it("says a declined phone was not let in, and ends the code when the window is closed", async () => {
    let scanned = true;
    serve({ machine_phone_code: () => OFFER, machine_phone_status: () => (scanned ? { state: "asking", requestId: "ask-1", fingerprint: FINGERPRINT } : { state: "waiting" }), machine_phone_decide: () => false });
    attachServer(PHONES);
    render(<MachinePage machineId={DEV.machineId} onBack={() => undefined} />);
    fireEvent.click(screen.getByTestId("ssh-pair-phone-button"));
    await screen.findByText("The phone was not let in.", {}, { timeout: 3000 });
    expect(calls("machine_phone_end")).toEqual([]);
    scanned = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByTestId("ssh-phone-qr-box");
    fireEvent.click(within(screen.getByTestId("ssh-pair-phone-modal")).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(calls("machine_phone_end")).toEqual([{ connectionId: "machine-1", codeId: "code-9" }]));
  });

  it("shows the server's own reason instead of a code no phone could use", async () => {
    const reason = "No phone can reach this server: it listens to itself only and is not connected to TerminalX Relay.";
    serve({ machine_phone_code: () => ({ unreachable: reason }) });
    attachServer(PHONES);
    render(<MachinePage machineId={DEV.machineId} onBack={() => undefined} />);
    fireEvent.click(screen.getByTestId("ssh-pair-phone-button"));
    expect((await screen.findByRole("alert")).textContent).toContain(reason);
    expect(mocks.qr).not.toHaveBeenCalled();
  });

  it("pairs over the connection with a server set up over SSH too, and offers Relay when no phone could reach it", async () => {
    let unreachable = true;
    serve({ machine_phone_code: () => (unreachable ? { unreachable: "No phone can reach this server." } : OFFER), machine_phone_status: () => ({ state: "waiting" }) });
    const vm = pairedMachine({ ...DEV, ssh: { target: "ubuntu@203.0.113.10", sshPort: 22, identityFile: null, remotePort: 6768, configPath: null } });
    attachServer(PHONES, vm);
    const page = render(<MachinePage machineId={vm.machineId} onBack={() => undefined} />);
    fireEvent.click(screen.getByTestId("ssh-pair-phone-button"));
    const callout = await screen.findByTestId("ssh-phone-loopback-callout");
    expect(within(callout).getByTestId("ssh-phone-enable-relay-button")).toBeTruthy();
    expect(within(callout).queryByTestId("ssh-phone-show-loopback-toggle")).toBeNull();
    unreachable = false;
    page.unmount();
    render(<MachinePage machineId={vm.machineId} onBack={() => undefined} />);
    fireEvent.click(screen.getByTestId("ssh-pair-phone-button"));
    await screen.findByTestId("ssh-phone-qr-box");
    expect(calls("ssh_start_phone_pair")).toEqual([]);
  });

  it("asks for an update on an older server, and leaves a computer with a window to its own settings", async () => {
    attachServer(ALL.filter((name) => name !== "machine/11"));
    const page = render(<MachinePage machineId={DEV.machineId} onBack={() => undefined} />);
    expect(screen.getByTestId("machine-pair-phone-text").textContent).toBe("dev-server runs TerminalX 0.2.33, which cannot pair a phone from here. Update it first.");
    expect(screen.queryByTestId("ssh-pair-phone-button")).toBeNull();
    page.unmount();
    const mac = pairedMachine({ ...DEV, hasWindow: true });
    attachServer(PHONES, mac);
    render(<MachinePage machineId={mac.machineId} onBack={() => undefined} />);
    expect(screen.queryByTestId("machine-phone-access")).toBeNull();
  });

  it("lists the server's phones with where they came from, and removes its own and a lost computer's", async () => {
    let phones = [
      { id: "a", label: "Sam's iPhone", from: "you" },
      { id: "b", label: "Thief", from: "gone", computer: "Lost Mac" },
      { id: "c", label: "Desk phone", from: "computer", computer: "Studio" },
      { id: "d", label: "Old phone", from: "unknown" },
    ];
    serve({ machine_phones: () => ({ phones }), machine_phones_remove: () => { phones = phones.filter((phone) => phone.id !== "b"); return { asked: true, agreed: true, removed: 1, left: [] }; } });
    attachServer(PHONES);
    render(<MachinePage machineId={DEV.machineId} onBack={() => undefined} />);
    const rows = await screen.findAllByTestId("machine-phone");
    expect(rows.map((row) => row.textContent)).toEqual([
      "Sam's iPhoneLet in from this computerRemove",
      "ThiefLet in from Lost Mac, which is no longer paired with dev-serverRemove",
      "Desk phoneLet in from Studio",
      "Old phoneNot known where it was let in from",
    ]);
    fireEvent.click(screen.getByRole("button", { name: "Remove Thief from dev-server" }));
    await waitFor(() => expect(screen.queryByText("Thief")).toBeNull());
    expect(calls("machine_phones_remove")).toEqual([{ connectionId: "machine-1", phoneId: "b" }]);
  });

  it("shows no alert when phone removal is cancelled, and reports an actual removal failure", async () => {
    let agreed = false;
    serve({
      machine_phones: () => ({ phones: [{ id: "a", label: "Sam's iPhone", from: "you" }] }),
      machine_phones_remove: () => ({ asked: true, agreed, removed: 0, left: ["Sam's iPhone"] }),
    });
    attachServer(PHONES);
    render(<MachinePage machineId={DEV.machineId} onBack={() => undefined} />);
    const button = await screen.findByRole("button", { name: "Remove Sam's iPhone from dev-server" });
    fireEvent.click(button);
    await waitFor(() => expect(calls("machine_phones_remove")).toEqual([{ connectionId: "machine-1", phoneId: "a" }]));
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("Sam's iPhone")).toBeTruthy();

    agreed = true;
    fireEvent.click(button);
    expect((await screen.findByRole("alert")).textContent).toBe("Sam's iPhone could not be removed and can still reach dev-server.");
  });

  describe("removing the server", () => {
    const LISTED = { phones: [{ id: "a", label: "Sam's iPhone", from: "you" }, { id: "b", label: "Old phone", from: "unknown" }, { id: "c", label: "Desk phone", from: "computer", computer: "Studio" }] };
    async function open() {
      render(<MachinePage machineId={DEV.machineId} onBack={() => undefined} />);
      fireEvent.click(within(screen.getByTestId("machine-remove")).getByRole("button", { name: "Remove" }));
      return screen.findByTestId("remove-machine");
    }

    it("names the phones let in from here, and leaves them unless told otherwise", async () => {
      serve({ machine_phones: () => LISTED, machines_remove: () => true });
      attachServer(PHONES);
      const dialog = await open();
      const asked = await within(dialog).findByTestId("remove-machine-phones");
      expect(asked.textContent).toContain("Sam's iPhone");
      expect(asked.textContent).not.toContain("Desk phone");
      expect(within(dialog).getByTestId("remove-machine-unknown-phones").textContent).toBe("Not known where it was let in from: Old phone. It stays.");
      fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
      await waitFor(() => expect(calls("machines_remove")).toHaveLength(1));
      expect(calls("machine_phones_remove")).toEqual([]);
    });

    it("removes them first when asked to, and nothing at all on a no", async () => {
      let agreed = false;
      serve({ machine_phones: () => LISTED, machines_remove: () => true, machine_phones_remove: () => ({ asked: true, agreed, removed: agreed ? 1 : 0, left: [] }) });
      attachServer(PHONES);
      const dialog = await open();
      fireEvent.click(await within(dialog).findByRole("checkbox", { name: "Remove its phones too" }));
      fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
      await waitFor(() => expect(calls("machine_phones_remove")).toEqual([{ connectionId: "machine-1", phoneId: null }]));
      await waitFor(() => expect((within(dialog).getByRole("button", { name: "Remove" }) as HTMLButtonElement).disabled).toBe(false));
      expect(calls("machines_remove")).toEqual([]);
      agreed = true;
      fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
      await waitFor(() => expect(calls("machines_remove")).toHaveLength(1));
    });

    it("says which phone is still in, and keeps the server until the person decides again", async () => {
      serve({ machine_phones: () => LISTED, machines_remove: () => true, machine_phones_remove: () => ({ asked: true, agreed: true, removed: 0, left: ["Sam's iPhone"] }) });
      attachServer(PHONES);
      const dialog = await open();
      fireEvent.click(await within(dialog).findByRole("checkbox", { name: "Remove its phones too" }));
      fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
      expect((await within(dialog).findByRole("alert")).textContent).toBe("Sam's iPhone could not be removed and can still reach dev-server. dev-server itself is not removed yet.");
      expect(calls("machines_remove")).toEqual([]);
    });

    it("promises nothing about phones when the server is out of reach", async () => {
      serve({ machines_remove: () => true });
      attach(DEV, null, { state: "offline" } as unknown as MachineConnectionState);
      const dialog = await open();
      expect(within(dialog).getByTestId("remove-machine-phones-unreachable").textContent).toContain("Any phone you let in to it stays.");
      expect(within(dialog).queryByRole("checkbox")).toBeNull();
      expect(calls("machine_phones")).toEqual([]);
    });
  });
});
