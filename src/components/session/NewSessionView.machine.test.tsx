import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expectNoAutocorrect } from "@/test/autocorrect";
import type { MachineProject, WorkspaceConnectionState } from "@terminalx/portable/workspace";
import type { MachineAgentReport } from "@/lib/machineNewSession";
import { pairedMachine } from "@/components/machines/machineFixtures.test-utils";
import type { MachineConnectionState } from "@/types/machines";

const mocks = vi.hoisted(() => ({
  openMachinePage: vi.fn(),
  runtimeAgents: null as MachineAgentReport[] | null,
  machineState: { state: "direct", route: { kind: "lan", endpoint: "ws://127.0.0.1:51234/machine/1" }, since: 1, rttMs: 11 } as MachineConnectionState,
  machineProjects: [] as MachineProject[],
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string) => {
    if (cmd === "list_harnesses") {
      return [{ id: "claude", name: "Claude Code", available: true }];
    }
    return null;
  }),
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => undefined) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(async () => null) }));
vi.mock("@/lib/machinePage", () => ({
  openMachinePage: mocks.openMachinePage,
}));
vi.mock("@/lib/cloudModels", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/cloudModels")>()),
  useCloudModelClient: () => null,
  useRuntimeModels: () => (mocks.runtimeAgents !== null ? { agents: mocks.runtimeAgents, models: [] } : null),
}));
vi.mock("@/lib/machineConnections", () => {
  const vm = pairedMachine({
    machineId: "m-ubuntu",
    name: "Ubuntu-resolute-latest-amd64-base",
    os: { family: "linux", version: "24.04" },
    ssh: { target: "root@37.27.224.90", sshPort: 22, identityFile: null, remotePort: 6768, configPath: null },
  });
  const fakeClient = {
    connection: { state: "connected", capabilities: ["machine/1", "session-base/1"] } as unknown as WorkspaceConnectionState,
    hasCapability: (cap: string) => cap === "session-base/1",
    onState: () => () => undefined,
    forProject: () => fakeClient,
  };
  return {
    useMachineConnections: () => ({
      ready: true,
      machines: [vm],
      states: { "m-ubuntu": mocks.machineState },
      connections: { "m-ubuntu": { target: { kind: "machine", machineId: "m-ubuntu" }, client: fakeClient } },
      attachErrors: {},
      error: null,
    }),
    machineConnection: () => ({
      machine: vm,
      state: mocks.machineState,
      connection: { target: { kind: "machine", machineId: "m-ubuntu" }, client: fakeClient },
      attachError: null,
    }),
    refreshPairedMachines: vi.fn(async () => undefined),
  };
});
vi.mock("@terminalx/portable/workspaceGit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@terminalx/portable/workspaceGit")>()),
  RemoteGit: class {
    branches = async () => ({
      branches: [
        { name: "main", current: true, remote: false },
        { name: "feat/login", current: false, remote: false },
        { name: "origin/feat/login", current: false, remote: true },
      ],
      current: "main",
      defaultBranch: "main",
    });
  },
}));
vi.mock("@/lib/machineCatalog", () => ({
  useMachineCatalog: () => ({
    machines: {
      "m-ubuntu": {
        source: "live",
        projects: mocks.machineProjects,
        sessions: [],
      },
    },
  }),
  machineAgentScope: (id: string) => ({ organizationId: "", workspaceId: `machine:${id}` }),
}));
vi.mock("@/lib/machineUpdate", () => ({
  useClientState: () => ({ state: "connected" }),
}));

const { NewSessionView } = await import("./NewSessionView");
const { TooltipProvider } = await import("@/components/ui/tooltip");
const sessions = await import("@/lib/sessions");
const prefs = await import("@/lib/prefs");

beforeEach(() => {
  localStorage.clear();
  mocks.openMachinePage.mockReset();
  mocks.runtimeAgents = [];
  mocks.machineProjects = [
    {
      projectId: "proj-cloud-demo",
      name: "cloud-demo",
      path: "/root/projects/cloud-demo",
      kind: "git",
      defaultBranch: "main",
      archived: false,
    },
  ];
  sessions.startMachineSessionIn("m-ubuntu", "proj-cloud-demo");
});

afterEach(cleanup);

const createButton = () => screen.getByRole<HTMLButtonElement>("button", { name: "Create on Ubuntu-resolute-latest-amd64-base" });

describe("NewSessionView on a paired remote machine", () => {
  it("renders the calm centered local layout with project pill, branch pill, compact Where chip, and helpful no-agents note with Open machine settings", () => {
    render(
      <TooltipProvider>
        <NewSessionView />
      </TooltipProvider>,
    );

    expect(screen.getByTestId("new-session-heading").textContent).toContain("What should we build today?");
    expect(screen.getByTestId("machine-project").textContent).toContain("cloud-demo");
    expect(screen.getByTestId("machine-branch").textContent).toContain("from main");

    const whereChip = screen.getByTestId("where-it-runs");
    expect(whereChip.textContent).toContain("Ubuntu-resolute-latest-amd64-base");
    expect(whereChip.className).toContain("max-w-[11rem]");

    const note = screen.getByTestId("machine-no-agents");
    expect(note.textContent).toContain("No coding agents are installed on Ubuntu-resolute-latest-amd64-base yet");
    fireEvent.click(screen.getByTestId("open-machine-settings"));
    expect(mocks.openMachinePage).toHaveBeenCalledWith("m-ubuntu");
  });

  it("shows no extra footer banner below the composer when the remote VM has a ready agent", async () => {
    mocks.runtimeAgents = [{ id: "claude", name: "Claude Code", signIn: "signedIn" }];
    await sessions.refreshHarnesses();
    render(
      <TooltipProvider>
        <NewSessionView />
      </TooltipProvider>,
    );

    expect(screen.getByTestId("new-session-heading").textContent).toContain("What should we build today?");
    expect(screen.getByTestId("machine-project").textContent).toContain("cloud-demo");
    expect(screen.queryByTestId("machine-no-agents")).toBeNull();
    expect(screen.queryByTestId("machine-form-line")).toBeNull();
  });

  it("says why a mode cannot be used there and waits for another, instead of taking one by itself", async () => {
    const reason = "TerminalX runs as root here. Choose the Auto mode.";
    mocks.runtimeAgents = [{ id: "claude", name: "Claude Code", signIn: "signedIn", withheldModes: [{ id: "bypassPermissions", reason }] }];
    prefs.setPrefs({ lastMode: "bypassPermissions" });
    await sessions.refreshHarnesses();
    render(<TooltipProvider><NewSessionView /></TooltipProvider>);
    expect((await screen.findByTestId("mode-refused")).textContent).toBe(reason);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Fix the login" } });
    expect(createButton().disabled).toBe(true);
    expect(prefs.getPrefs().lastMode).toBe("bypassPermissions");
  });

  it("says nothing of modes where the machine withholds none", async () => {
    mocks.runtimeAgents = [{ id: "claude", name: "Claude Code", signIn: "signedIn" }];
    prefs.setPrefs({ lastMode: "bypassPermissions" });
    await sessions.refreshHarnesses();
    render(<TooltipProvider><NewSessionView /></TooltipProvider>);
    expect(screen.queryByTestId("mode-refused")).toBeNull();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Fix the login" } });
    await waitFor(() => expect(createButton().disabled).toBe(false));
  });

  it("picks the machine's base branch with the same searchable branch picker as a local session", async () => {
    render(
      <TooltipProvider>
        <NewSessionView />
      </TooltipProvider>,
    );
    fireEvent.click(screen.getByTestId("machine-branch"));
    const menu = await screen.findByTestId("base-branch-menu");
    const search = within(menu).getByRole("combobox", { name: "Search branches" });
    expectNoAutocorrect(search);
    await waitFor(() => expect(within(menu).getAllByRole("option").map((o) => o.getAttribute("aria-label"))).toEqual(["main default branch", "feat/login"]));
    fireEvent.change(search, { target: { value: "login" } });
    fireEvent.keyDown(search, { key: "Enter" });
    await waitFor(() => expect(screen.getByTestId("machine-branch").textContent).toContain("from feat/login"));
  });
});
