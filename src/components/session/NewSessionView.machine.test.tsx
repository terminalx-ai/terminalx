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
  capabilities: ["machine/1", "session-base/1", "pipeline/1", "composer/3", "composer/4", "composer/6"] as string[],
  createMachineSession: vi.fn(),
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
    ssh: { target: "root@203.0.113.10", sshPort: 22, identityFile: null, remotePort: 6768, configPath: null },
  });
  const fakeClient = {
    get connection() {
      return { state: "connected", capabilities: mocks.capabilities } as unknown as WorkspaceConnectionState;
    },
    hasCapability: (cap: string) => mocks.capabilities.includes(cap),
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
vi.mock("@/lib/machineNewSession", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/machineNewSession")>()),
  createMachineSession: mocks.createMachineSession,
}));

const { NewSessionView } = await import("./NewSessionView");
const { TooltipProvider } = await import("@/components/ui/tooltip");
const sessions = await import("@/lib/sessions");

beforeEach(() => {
  localStorage.clear();
  mocks.openMachinePage.mockReset();
  mocks.createMachineSession.mockReset().mockResolvedValue({ key: "machine:m-ubuntu:proj-cloud-demo:s-1", sessionId: "s-1", tabId: "t-1", startError: null, pipelineNote: null });
  mocks.capabilities = ["machine/1", "session-base/1", "pipeline/1", "composer/3", "composer/4", "composer/6"];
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

  it("toggles Work on a copy off for a machine git project, hides MachineBranchMenu, and sends useWorktree false with null baseRef", async () => {
    mocks.runtimeAgents = [{ id: "claude", name: "Claude Code", signIn: "signedIn" }];
    await sessions.refreshHarnesses();
    render(
      <TooltipProvider>
        <NewSessionView />
      </TooltipProvider>,
    );

    expect(screen.getByTestId("machine-branch")).toBeTruthy();
    fireEvent.click(screen.getByTestId("new-session-add-context"));
    const toggle = await screen.findByRole("switch", { name: "New worktree on the machine" });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(toggle);

    await waitFor(() => expect(screen.queryByTestId("machine-branch")).toBeNull());
    expect(screen.getByTestId("machine-current-branch").textContent).toContain("main");

    fireEvent.change(screen.getByRole("textbox", { name: "Prompt" }), { target: { value: "Edit directly on main" } });
    fireEvent.click(screen.getByTestId("new-session-create"));
    await waitFor(() => expect(mocks.createMachineSession).toHaveBeenCalledTimes(1));
    expect(mocks.createMachineSession.mock.calls[0][1]).toMatchObject({
      useWorktree: false,
      baseRef: null,
      prompt: "Edit directly on main",
    });
  });

  it("exposes Auto PR menu on a paired machine and passes pipeline options on create", async () => {
    mocks.runtimeAgents = [{ id: "claude", name: "Claude Code", signIn: "signedIn" }];
    await sessions.refreshHarnesses();
    render(
      <TooltipProvider>
        <NewSessionView />
      </TooltipProvider>,
    );

    const autoPr = screen.getByTestId("auto-pr");
    expect(autoPr.getAttribute("data-on")).toBe("false");
    fireEvent.click(autoPr);
    const modeItem = await screen.findByTestId("auto-pr-mode");
    fireEvent.click(modeItem);
    fireEvent.keyDown(screen.getByTestId("auto-pr-menu"), { key: "Escape" });
    await waitFor(() => expect(screen.getByTestId("auto-pr").getAttribute("data-on")).toBe("true"));

    fireEvent.change(screen.getByRole("textbox", { name: "Prompt" }), { target: { value: "Ship feature" } });
    fireEvent.click(screen.getByTestId("new-session-create"));
    await waitFor(() => expect(mocks.createMachineSession).toHaveBeenCalledTimes(1));
    expect(mocks.createMachineSession.mock.calls[0][1]).toMatchObject({
      pipeline: true,
      pipelineOptions: expect.objectContaining({ resolveConflicts: expect.any(Boolean) }),
    });
  });

  it("allows attachment-only prompt on a machine with composer/3+composer/4 and passes images to createMachineSession", async () => {
    mocks.runtimeAgents = [{ id: "claude", name: "Claude Code", signIn: "signedIn" }];
    await sessions.refreshHarnesses();
    render(
      <TooltipProvider>
        <NewSessionView />
      </TooltipProvider>,
    );

    const createBtn = screen.getByTestId("new-session-create");
    expect(createBtn.hasAttribute("disabled")).toBe(true);
    const file = new File(["abc"], "shot.png", { type: "image/png" });
    fireEvent.paste(screen.getByRole("textbox", { name: "Prompt" }), {
      clipboardData: { files: [file], items: [{ kind: "file", type: "image/png", getAsFile: () => file }], types: ["Files"] },
    });
    await waitFor(() => expect(createBtn.hasAttribute("disabled")).toBe(false));
    fireEvent.click(createBtn);
    await waitFor(() => expect(mocks.createMachineSession).toHaveBeenCalledTimes(1));
    expect(mocks.createMachineSession.mock.calls[0][1]).toMatchObject({
      prompt: "",
      images: [expect.objectContaining({ mediaType: "image/png", name: "shot.png" })],
    });
  });

  it("generates a new clientRequestId when replacing an unnamed pasted screenshot after a lost answer", async () => {
    mocks.runtimeAgents = [{ id: "claude", name: "Claude Code", signIn: "signedIn" }];
    await sessions.refreshHarnesses();
    mocks.createMachineSession.mockRejectedValueOnce(new Error("connection lost"));
    render(
      <TooltipProvider>
        <NewSessionView />
      </TooltipProvider>,
    );

    const textbox = screen.getByRole("textbox", { name: "Prompt" });
    const first = new File(["first"], "", { type: "image/png" });
    fireEvent.paste(textbox, {
      clipboardData: { files: [first], items: [{ kind: "file", type: "image/png", getAsFile: () => first }], types: ["Files"] },
    });
    const createBtn = screen.getByTestId("new-session-create");
    await waitFor(() => expect(createBtn.hasAttribute("disabled")).toBe(false));
    fireEvent.click(createBtn);
    await waitFor(() => expect(mocks.createMachineSession).toHaveBeenCalledTimes(1));
    const firstId = mocks.createMachineSession.mock.calls[0][2];

    // Remove the first unnamed screenshot and paste a replacement unnamed screenshot.
    fireEvent.click(screen.getByRole("button", { name: /^Remove/ }));
    const second = new File(["second"], "", { type: "image/png" });
    fireEvent.paste(textbox, {
      clipboardData: { files: [second], items: [{ kind: "file", type: "image/png", getAsFile: () => second }], types: ["Files"] },
    });
    await waitFor(() => expect(createBtn.hasAttribute("disabled")).toBe(false));
    fireEvent.click(createBtn);
    await waitFor(() => expect(mocks.createMachineSession).toHaveBeenCalledTimes(2));
    const secondId = mocks.createMachineSession.mock.calls[1][2];
    expect(secondId).not.toBe(firstId);
  });

  it("disables issuePipeline when Work on a copy is toggled off on a machine", async () => {
    mocks.runtimeAgents = [{ id: "claude", name: "Claude Code", signIn: "signedIn" }];
    await sessions.refreshHarnesses();
    const { openMachineDraft, resetNewSessionSeedForTests } = await import("./MachineNewSession");
    openMachineDraft("m-ubuntu", {
      prompt: "Fix issue",
      issue: { provider: "github", id: "99", identifier: "#99", title: "Fix it", url: "https://github.com/acme/api/issues/99", body: "Details" } as never,
      issueProjectPath: null,
    });
    render(
      <TooltipProvider>
        <NewSessionView />
      </TooltipProvider>,
    );

    fireEvent.click(screen.getByTestId("new-session-add-context"));
    const toggle = await screen.findByRole("switch", { name: "New worktree on the machine" });
    fireEvent.click(toggle);
    await waitFor(() => expect(screen.queryByTestId("machine-branch")).toBeNull());

    fireEvent.click(screen.getByTestId("new-session-create"));
    await waitFor(() => expect(mocks.createMachineSession).toHaveBeenCalledTimes(1));
    expect(mocks.createMachineSession.mock.calls[0][1]).toMatchObject({
      useWorktree: false,
      issue: expect.objectContaining({ pipeline: false }),
    });
    resetNewSessionSeedForTests();
  });

  it("enables pre-start attachments on machines with composer/3+composer/4 and avoids cloud wording when unsupported", async () => {
    mocks.runtimeAgents = [{ id: "claude", name: "Claude Code", signIn: "signedIn" }];
    await sessions.refreshHarnesses();
    const view = render(
      <TooltipProvider>
        <NewSessionView />
      </TooltipProvider>,
    );

    fireEvent.click(screen.getByTestId("new-session-add-context"));
    const attachRow = await screen.findByTestId("new-session-attach-action");
    expect(attachRow.textContent).toContain("Attach files or images");

    // Composer/3 only (no composer/4): images only.
    mocks.capabilities = ["machine/1", "session-base/1", "composer/3"];
    view.rerender(
      <TooltipProvider>
        <NewSessionView />
      </TooltipProvider>,
    );
    expect(screen.getByTestId("new-session-attach-action").textContent).toContain("Attach images");

    // Older machine without composer/3: hides attach action and never mentions "cloud session" on paste.
    mocks.capabilities = ["machine/1", "session-base/1"];
    view.rerender(
      <TooltipProvider>
        <NewSessionView />
      </TooltipProvider>,
    );
    expect(screen.queryByTestId("new-session-attach-action")).toBeNull();
    const file = new File(["abc"], "shot.png", { type: "image/png" });
    fireEvent.paste(screen.getByRole("textbox", { name: "Prompt" }), {
      clipboardData: { files: [file], items: [{ kind: "file", type: "image/png", getAsFile: () => file }], types: ["Files"] },
    });
    const notice = await screen.findByTestId("new-session-attach-notice");
    expect(notice.textContent).toContain("Ubuntu-resolute-latest-amd64-base");
    expect(notice.textContent).not.toMatch(/cloud session/i);
  });
});
