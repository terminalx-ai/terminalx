import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getPrefs, setPrefs } from "@/lib/prefs";
import { resetQuickSetupForTests } from "@/lib/quickSetup";
import type { HarnessInfo, Project } from "@/types/session";
import { SetupGuideDialog, SetupGuidePage, STARTER_SWARM_PROMPT } from "./SetupGuide";

const mocks = vi.hoisted(() => ({
  store: {
    harnesses: [] as HarnessInfo[],
    projects: [] as Project[],
  },
  refreshHarnesses: vi.fn(async () => {}),
  openNewSessionWithPrompt: vi.fn(),
  checkAgentReadiness: vi.fn(),
  startAgentSetup: vi.fn(async () => {}),
  cancelAgentSetup: vi.fn(),
  antigravitySignInStart: vi.fn(),
  antigravitySignInStatus: vi.fn(),
  antigravitySignInComplete: vi.fn(),
  antigravitySignInCancel: vi.fn(),
  discoverSshConfigHosts: vi.fn(),
  sshConnectAndPair: vi.fn(),
  refreshPairedMachines: vi.fn(async () => {}),
  getSidekickSettings: vi.fn(),
  setSidekickSettings: vi.fn(),
  foundProjects: vi.fn(),
  copyText: vi.fn(async () => {}),
  attachProject: vi.fn(),
  chooseProjectFolder: vi.fn(),
  openProjectStart: vi.fn(),
  listDir: vi.fn(),
  computerPermissionStatus: vi.fn(),
  computerOpenPermission: vi.fn(),
  openNotificationSettings: vi.fn(async () => ({ ok: true })),
}));

vi.mock("@/lib/sessions", () => ({
  useSessionStore: () => mocks.store,
  refreshHarnesses: mocks.refreshHarnesses,
  openNewSessionWithPrompt: mocks.openNewSessionWithPrompt,
}));

vi.mock("@/lib/agentReadiness", () => ({
  checkAgentReadiness: mocks.checkAgentReadiness,
  onReadiness: () => () => {},
}));

vi.mock("@/lib/agentSetupFlow", () => ({
  useAgentSetupFlows: () => ({}),
  setupActive: () => false,
  startAgentSetup: mocks.startAgentSetup,
  cancelAgentSetup: mocks.cancelAgentSetup,
}));

vi.mock("@/components/session/AgentSetup", () => ({ SetupRun: () => null, setupStatus: () => "Installing" }));
vi.mock("@/components/ui/NotificationsOffCard", () => ({
  fetchNotificationOsStatus: async () => ({ permission: "denied", doNotDisturb: false, settingsDeepLinkSupported: true }),
  openNotificationSettings: mocks.openNotificationSettings,
}));

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    api: { ...actual.api, computerPermissionStatus: mocks.computerPermissionStatus, computerOpenPermission: mocks.computerOpenPermission },
    fs: { ...actual.fs, listDir: mocks.listDir },
    antigravity: {
      ...actual.antigravity,
      signInStart: mocks.antigravitySignInStart,
      signInStatus: mocks.antigravitySignInStatus,
      signInComplete: mocks.antigravitySignInComplete,
      signInCancel: mocks.antigravitySignInCancel,
    },
  };
});

vi.mock("@/lib/sshConfigDiscovery", () => ({
  discoverSshConfigHosts: mocks.discoverSshConfigHosts,
}));

vi.mock("@/lib/sshFleet", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/sshFleet")>()),
  sshConnectAndPair: mocks.sshConnectAndPair,
}));

vi.mock("@/lib/machineConnections", () => ({
  refreshPairedMachines: mocks.refreshPairedMachines,
}));

vi.mock("@/lib/modelLoadouts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/modelLoadouts")>();
  return {
    ...actual,
    getSidekickSettings: mocks.getSidekickSettings,
    setSidekickSettings: mocks.setSidekickSettings,
  };
});

vi.mock("@/lib/projectStart", () => ({
  attachProject: mocks.attachProject,
  chooseProjectFolder: mocks.chooseProjectFolder,
  openProjectStart: mocks.openProjectStart,
  projectStart: {
    found: mocks.foundProjects,
  },
}));

vi.mock("@/lib/clipboard", () => ({
  copyText: mocks.copyText,
}));

vi.mock("@/components/models/ModelSelectionDialog", () => ({
  ModelSelectionDialog: ({
    value,
    onChange,
    testId,
  }: {
    value: { agent: string | null; model: string | null; effort: string | null };
    onChange: (next: { agent: string | null; model: string | null; effort: string | null }) => void;
    testId?: string;
  }) => (
    <button
      type="button"
      data-testid={testId ?? "mock-model-selection-dialog"}
      onClick={() => onChange({ agent: "codex", model: "gpt-5.4", effort: "high" })}
    >
      {value.agent ?? "none"}:{value.model ?? "default"}
    </button>
  ),
}));

const caps = {
  images: true,
  steer: true,
  permissionModes: true,
  effort: true,
  slashCommands: true,
  atMentions: true,
  fork: true,
  resume: true,
};

beforeEach(() => {
  vi.clearAllMocks();
  resetQuickSetupForTests();
  setPrefs({
    onboardingStatus: "pending",
    lastAgent: "claude",
    lastAgentChosen: false,
    lastModel: {},
    lastEffort: {},
    lastMode: "manual",
  });

  mocks.store.harnesses = [
    {
      id: "claude",
      name: "Claude Code",
      binary: "claude",
      available: true,
      installable: true,
      installHint: "",
      installUrl: "https://example.test/claude",
      caps,
    },
    {
      id: "codex",
      name: "Codex",
      binary: "codex",
      available: true,
      installable: true,
      installHint: "",
      installUrl: "https://example.test/codex",
      caps,
    },
    {
      id: "antigravity",
      name: "Antigravity",
      binary: "agy",
      available: true,
      installable: false,
      installHint: "",
      installUrl: "https://example.test/agy",
      caps,
    },
    {
      id: "gemini",
      name: "Gemini CLI",
      binary: "gemini",
      available: false,
      installable: false,
      installHint: "npm install -g @google/gemini-cli",
      installUrl: "https://example.test/gemini",
      caps,
    },
  ];
  mocks.store.projects = [];

  mocks.checkAgentReadiness.mockImplementation(async (id: string) => {
    if (id === "claude") return { state: "ready", checkedAt: "2026-12-22T00:00:00Z", version: "2.1.0" };
    if (id === "codex") return { state: "signed_out", checkedAt: "2026-12-22T00:00:00Z", version: "0.99.0" };
    return { state: "unknown", checkedAt: "2026-12-22T00:00:00Z", version: null };
  });
  mocks.antigravitySignInStart.mockResolvedValue({
    flowId: "flow-1",
    accountKey: "local",
    phase: "waiting",
    authorizationUrl: "https://antigravity.google/oauth-callback?state=s1",
  });
  mocks.antigravitySignInStatus.mockResolvedValue({
    flowId: "flow-1",
    accountKey: "local",
    phase: "waiting",
    authorizationUrl: "https://antigravity.google/oauth-callback?state=s1",
  });
  mocks.antigravitySignInComplete.mockResolvedValue({
    flowId: "flow-1",
    accountKey: "local",
    phase: "signed_in",
  });
  mocks.antigravitySignInCancel.mockResolvedValue({
    flowId: "flow-1",
    accountKey: "local",
    phase: "cancelled",
  });
  mocks.discoverSshConfigHosts.mockResolvedValue([
    { alias: "gpu-dev", hostName: "10.0.0.42", user: "ubuntu", port: 2222 },
  ]);
  mocks.sshConnectAndPair.mockResolvedValue({
    machine: { machineId: "m-1", name: "gpu-dev" },
  });
  mocks.getSidekickSettings.mockResolvedValue({
    enabled: false,
    activeProfileId: null,
    rules: {
      delegateRepoSearch: true,
      delegateLogParsing: true,
      delegateTestLoops: true,
      delegateDiffSummaries: true,
      maxSummaryChars: 4000,
      maxSidekickTurns: 4,
      readOnlySidekick: true,
    },
    profiles: [],
  });
  mocks.setSidekickSettings.mockImplementation(async (next) => next);
  mocks.foundProjects.mockResolvedValue([
    { path: "/tmp/starter-app", name: "starter-app", agents: ["claude"] },
  ]);
  mocks.attachProject.mockResolvedValue({ path: "/tmp/starter-app", name: "starter-app" });
  mocks.chooseProjectFolder.mockResolvedValue("/tmp/picked-repo");
  mocks.listDir.mockResolvedValue([{ name: "src", path: "src", isDir: true }, { name: "README.md", path: "README.md", isDir: false }]);
  mocks.computerPermissionStatus.mockResolvedValue({ platform: "macos", helperAppPath: null, helperUnavailableReason: null, permissions: [{ id: "accessibility", status: "not-granted" }, { id: "screenshots", status: "granted" }] });
});

afterEach(cleanup);

const now = () => document.querySelector<HTMLElement>("[aria-current='step']")!;
const open = () => now()?.textContent ?? "";
const demo = { path: "/tmp/demo", name: "demo", kind: "git" } as Project;

describe("the setup guide", () => {
  it("ticks an agent that is already here by itself and opens the project step", async () => {
    render(<SetupGuidePage />);
    await waitFor(() => expect(open()).toContain("Add a project"));
    expect(screen.getByText("Claude Code is ready")).toBeTruthy();
    // The other steps can be opened again from their name.
    fireEvent.click(screen.getByRole("button", { name: "Agent" }));
    expect(open()).toContain("Press the one new sessions should start with");
    fireEvent.click(within(now()).getByTestId("setup-continue"));
    expect(open()).toContain("Add a project");
  });

  it("offers one solid install when nothing is installed, and lets it wait", async () => {
    mocks.store.harnesses = mocks.store.harnesses.map((harness) => ({ ...harness, available: false }));
    render(<SetupGuidePage />);
    fireEvent.click(await screen.findByRole("button", { name: "Install Claude Code and sign in" }));
    expect(mocks.startAgentSetup).toHaveBeenCalledWith("claude", "install", { chain: true });
    // An agent the app cannot install waits behind one button, with its command.
    expect(screen.queryByTestId("setup-agent-gemini")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Other agents" }));
    fireEvent.click(screen.getByRole("button", { name: "Copy install command for Gemini CLI" }));
    expect(mocks.copyText).toHaveBeenCalledWith("npm install -g @google/gemini-cli");
    fireEvent.click(screen.getByTestId("setup-pass-agent"));
    expect(open()).toContain("Add a project");
  });

  it("signs in to an installed agent, and takes Antigravity's code in place", async () => {
    mocks.checkAgentReadiness.mockResolvedValue({ state: "signed_out", checkedAt: null, version: null });
    render(<SetupGuidePage />);
    fireEvent.click(await screen.findByRole("button", { name: "Sign in to Codex" }));
    expect(mocks.startAgentSetup).toHaveBeenCalledWith("codex", "login", { chain: false });
    fireEvent.click(screen.getByRole("button", { name: "Sign in to Antigravity" }));
    await waitFor(() => expect(mocks.antigravitySignInStart).toHaveBeenCalledWith("local"));
    fireEvent.change(await screen.findByTestId("setup-agy-code"), { target: { value: "AGY-CODE-42" } });
    fireEvent.click(screen.getByTestId("setup-agy-submit"));
    await waitFor(() => expect(mocks.antigravitySignInComplete).toHaveBeenCalledWith("flow-1", "AGY-CODE-42"));
  });

  it("chooses which ready agent new sessions start with", async () => {
    mocks.checkAgentReadiness.mockResolvedValue({ state: "ready", checkedAt: null, version: null });
    render(<SetupGuidePage />);
    await waitFor(() => expect(open()).toContain("Add a project"));
    fireEvent.click(screen.getByRole("button", { name: "Agent" }));
    fireEvent.click(screen.getByRole("button", { name: "Start new sessions with Codex" }));
    expect(getPrefs()).toMatchObject({ lastAgent: "codex", lastAgentChosen: true });
  });

  it("adds a project that was found, or a folder that is chosen, without leaving the guide", async () => {
    render(<SetupGuidePage />);
    fireEvent.click(await screen.findByRole("button", { name: "Add starter-app" }));
    await waitFor(() => expect(mocks.attachProject).toHaveBeenCalledWith("/tmp/starter-app", { openSession: false }));
    fireEvent.click(screen.getByTestId("setup-open-folder"));
    await waitFor(() => expect(mocks.attachProject).toHaveBeenCalledWith("/tmp/picked-repo", { openSession: false }));
    fireEvent.click(screen.getByTestId("setup-clone"));
    expect(mocks.openProjectStart).toHaveBeenCalledWith("github");
    expect(getPrefs().onboardingStatus).toBe("pending");
  });

  it("says why a project could not be added", async () => {
    mocks.attachProject.mockRejectedValue(new Error("The folder is gone"));
    render(<SetupGuidePage />);
    fireEvent.click(await screen.findByRole("button", { name: "Add starter-app" }));
    expect((await screen.findByRole("alert")).textContent).toContain("The folder is gone");
  });

  it("starts from the careful choice, moves with the arrows, and asks before full access", async () => {
    mocks.store.projects = [demo];
    render(<SetupGuidePage />);
    await waitFor(() => expect(open()).toContain("Choose what it may do without asking"));
    const choice = screen.getByRole("radiogroup", { name: "What it may do without asking" });
    expect(within(choice).getByRole("radio", { checked: true }).textContent).toContain("Ask every time");
    fireEvent.keyDown(choice, { key: "ArrowDown" });
    expect(getPrefs().lastMode).toBe("auto");
    fireEvent.click(within(choice).getByRole("radio", { name: /^Full access/ }));
    // The dialog that spells it out decides; until then nothing changed.
    expect(getPrefs().lastMode).toBe("auto");
    fireEvent.click(within(now()).getByTestId("setup-continue"));
    expect(open()).toContain("Try a first task");
  });

  it("offers tasks for the project, and starting one finishes the guide", async () => {
    mocks.store.projects = [demo];
    render(<SetupGuidePage />);
    await waitFor(() => expect(open()).toContain("Choose what it may do"));
    fireEvent.click(within(now()).getByTestId("setup-continue"));
    fireEvent.click(screen.getByRole("button", { name: "Explain this codebase" }));
    expect(mocks.openNewSessionWithPrompt).toHaveBeenCalledWith(expect.stringContaining("Walk me through this repository"), { projectPath: "/tmp/demo" });
    expect(getPrefs().onboardingStatus).toBe("completed");
  });

  it("can start the task that several agents share", async () => {
    mocks.store.projects = [demo];
    render(<SetupGuidePage />);
    await waitFor(() => expect(open()).toContain("Choose what it may do"));
    fireEvent.click(within(now()).getByTestId("setup-continue"));
    fireEvent.click(screen.getByRole("button", { name: "Map it with several agents" }));
    expect(mocks.openNewSessionWithPrompt).toHaveBeenCalledWith(STARTER_SWARM_PROMPT, { projectPath: "/tmp/demo" });
  });

  it("remembers that it was skipped, and that it was closed as a dialog", async () => {
    render(<SetupGuidePage />);
    fireEvent.click(screen.getByTestId("setup-skip"));
    expect(getPrefs().onboardingStatus).toBe("dismissed");
    cleanup();
    setPrefs({ onboardingStatus: "completed" });
    const onOpenChange = vi.fn();
    render(<SetupGuideDialog open onOpenChange={onOpenChange} />);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(getPrefs().onboardingStatus).toBe("completed");
  });
});

describe("more to set up", () => {
  const more = async () => {
    render(<SetupGuidePage onOpenSettings={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: /More to set up/ }));
    await screen.findByTestId("setup-host-gpu-dev");
  };

  it("sets the model and the cheaper helper", async () => {
    await more();
    fireEvent.click(screen.getByTestId("setup-model-picker"));
    expect(getPrefs()).toMatchObject({ lastAgent: "codex", lastModel: { codex: "gpt-5.4" }, lastEffort: { codex: "high" } });
    fireEvent.click(screen.getByTestId("setup-sidekick-toggle"));
    await waitFor(() => expect(mocks.setSidekickSettings).toHaveBeenCalledWith(expect.objectContaining({ enabled: true, activeProfileId: "codex-fast" })));
  });

  it("pairs a computer from the SSH config", async () => {
    await more();
    const host = screen.getByTestId("setup-host-gpu-dev");
    expect(host.textContent).toContain("ubuntu@10.0.0.42:2222");
    fireEvent.click(screen.getByTestId("setup-pair-gpu-dev"));
    await waitFor(() => expect(host.textContent).toContain("Paired"));
    expect(mocks.sshConnectAndPair).toHaveBeenCalledWith(expect.objectContaining({ target: "gpu-dev", sshPort: 2222, identityFile: null }));
    expect(mocks.refreshPairedMachines).toHaveBeenCalled();
  });

  it.each([
    ["it has to be paired by hand", { fallbackToManualPair: true, fallbackReason: "Host requires manual 6-digit pairing code." }, "Host requires manual 6-digit pairing code."],
    [
      "no release for servers is signed yet",
      { deploy: { status: "error", healthOk: false, message: "no_signed_release:there is no signed TerminalX for servers from 0.2.52 on" } },
      "TerminalX can't be set up or started again on this server yet. The version for servers that this app installs isn't out yet. Nothing was installed on your server, and servers where TerminalX is running go on as before. Try again later; you won't need a new version of the app for it.",
    ],
    [
      "the look-up failed",
      { deploy: { status: "error", healthOk: false, message: "no_signed_release:list releases from https://api.github.com/repos: Connection refused" } },
      "no_signed_release:list releases from https://api.github.com/repos: Connection refused",
    ],
  ])("does not claim a pairing when %s", async (_, result, shown) => {
    mocks.sshConnectAndPair.mockResolvedValueOnce({ machine: null, tunnel: null, ...result });
    await more();
    fireEvent.click(screen.getByTestId("setup-pair-gpu-dev"));
    expect((await screen.findByRole("alert")).textContent).toBe(shown);
    expect(screen.getByTestId("setup-host-gpu-dev").textContent).not.toContain("Paired");
    expect(mocks.refreshPairedMachines).not.toHaveBeenCalled();
  });

  it("lists what the system may be asked for, without asking for any of it", async () => {
    render(<SetupGuidePage />);
    fireEvent.click(screen.getByRole("button", { name: /What TerminalX may use/ }));
    const access = await screen.findByTestId("system-access");
    await waitFor(() => expect(access.textContent).toContain("Accessibility"));
    expect(within(access).getByText("Microphone")).toBeTruthy();
    expect(within(access).getByText("Off")).toBeTruthy();
    expect(within(access).queryByRole("button", { name: "Allow Screen Recording" })).toBeNull();
    expect(mocks.computerOpenPermission).not.toHaveBeenCalled();
    fireEvent.click(within(access).getByRole("button", { name: "Allow Accessibility" }));
    expect(mocks.computerOpenPermission).toHaveBeenCalledWith("accessibility");
  });
});
