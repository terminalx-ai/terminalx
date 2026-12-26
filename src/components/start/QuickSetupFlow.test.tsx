import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getPrefs, setPrefs } from "@/lib/prefs";
import { resetQuickSetupForTests } from "@/lib/quickSetup";
import type { HarnessInfo, Project } from "@/types/session";
import { QuickSetupFlow, STARTER_SWARM_PROMPT } from "./QuickSetupFlow";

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
  openLocalProject: vi.fn(),
  openRecentProject: vi.fn(),
  foundProjects: vi.fn(),
  copyText: vi.fn(async () => {}),
}));

vi.mock("@/lib/sessions", () => ({
  useSessionStore: () => mocks.store,
  refreshHarnesses: mocks.refreshHarnesses,
  openNewSessionWithPrompt: mocks.openNewSessionWithPrompt,
}));

vi.mock("@/lib/agentReadiness", () => ({
  checkAgentReadiness: mocks.checkAgentReadiness,
}));

vi.mock("@/lib/agentSetupFlow", () => ({
  useAgentSetupFlows: () => ({}),
  setupActive: () => false,
  startAgentSetup: mocks.startAgentSetup,
  cancelAgentSetup: mocks.cancelAgentSetup,
}));

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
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
  openLocalProject: mocks.openLocalProject,
  openRecentProject: mocks.openRecentProject,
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
  mocks.openLocalProject.mockResolvedValue({ path: "/tmp/picked-repo", name: "picked-repo" });
  mocks.openRecentProject.mockResolvedValue({ path: "/tmp/starter-app", name: "starter-app" });
});

afterEach(cleanup);

describe("QuickSetupFlow", () => {
  it("probes detected agents in Step 1 and supports inline sign-in and install hints", async () => {
    render(<QuickSetupFlow open onOpenChange={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByTestId("quick-setup-agent-claude").textContent).toContain("Ready");
    });
    expect(screen.getByTestId("quick-setup-agent-codex").textContent).toContain("Sign in needed");
    expect(screen.getByTestId("quick-setup-agent-gemini").textContent).toContain(
      "npm install -g @google/gemini-cli",
    );

    // 1-click inline sign-in for Codex triggers agentSetupFlow login.
    const codexCard = screen.getByTestId("quick-setup-agent-codex");
    const codexSignIn = codexCard.querySelector("button");
    expect(codexSignIn).toBeTruthy();
    fireEvent.click(codexSignIn!);
    expect(mocks.startAgentSetup).toHaveBeenCalledWith("codex", "login", { chain: false });

    // 1-click inline browser sign-in for Antigravity starts flow and supports code exchange completion.
    const agyCard = screen.getByTestId("quick-setup-agent-antigravity");
    const agySignIn = agyCard.querySelector("button");
    expect(agySignIn).toBeTruthy();
    fireEvent.click(agySignIn!);
    await waitFor(() => expect(mocks.antigravitySignInStart).toHaveBeenCalledWith("local"));
    const codeInput = await screen.findByTestId("quick-setup-agy-code");
    fireEvent.change(codeInput, { target: { value: "AGY-CODE-42" } });
    fireEvent.click(screen.getByTestId("quick-setup-agy-submit"));
    await waitFor(() =>
      expect(mocks.antigravitySignInComplete).toHaveBeenCalledWith("flow-1", "AGY-CODE-42"),
    );

    // Copy install hint for missing non-installable agent.
    fireEvent.click(screen.getByRole("button", { name: "Copy install command for Gemini CLI" }));
    expect(mocks.copyText).toHaveBeenCalledWith("npm install -g @google/gemini-cli");
  });

  it("discovers safe SSH hosts in Step 2 and supports 1-click pairing or skipping", async () => {
    render(<QuickSetupFlow open onOpenChange={vi.fn()} initialStep={1} />);

    const hostCard = await screen.findByTestId("quick-setup-ssh-host-gpu-dev");
    expect(hostCard.textContent).toContain("ubuntu@10.0.0.42");
    expect(hostCard.textContent).toContain("port 2222");

    fireEvent.click(screen.getByTestId("quick-setup-pair-gpu-dev"));
    await waitFor(() => {
      expect(mocks.sshConnectAndPair).toHaveBeenCalledWith(
        expect.objectContaining({
          target: "gpu-dev",
          sshPort: 2222,
          identityFile: null,
        }),
      );
    });
    await waitFor(() => {
      expect(hostCard.textContent).toContain("Paired");
    });
    expect(mocks.refreshPairedMachines).toHaveBeenCalled();
  });

  it("reports an error instead of Paired when sshConnectAndPair returns machine: null (fallback or failed health check)", async () => {
    mocks.sshConnectAndPair.mockResolvedValueOnce({
      machine: null,
      tunnel: null,
      deploy: { healthOk: true, message: "ok" },
      fallbackToManualPair: true,
      fallbackReason: "Host requires manual 6-digit pairing code.",
    });
    render(<QuickSetupFlow open onOpenChange={vi.fn()} initialStep={1} />);

    const hostCard = await screen.findByTestId("quick-setup-ssh-host-gpu-dev");
    fireEvent.click(screen.getByTestId("quick-setup-pair-gpu-dev"));
    await waitFor(() => {
      expect(hostCard.textContent).toContain("Host requires manual 6-digit pairing code.");
    });
    expect(hostCard.textContent).not.toContain("Paired");
    expect(mocks.refreshPairedMachines).not.toHaveBeenCalled();
  });

  it.each([
    [
      "says that it cannot be set up or started again while no release for servers is signed",
      "no_signed_release:there is no signed TerminalX for servers from 0.2.52 on",
      "TerminalX can't be set up or started again on this server yet. The version for servers that this app installs isn't out yet. Nothing was installed on your server, and servers where TerminalX is running go on as before. Try again later; you won't need a new version of the app for it.",
    ],
    [
      "does not say so when the look-up failed",
      "no_signed_release:list releases from https://api.github.com/repos: Connection refused",
      "no_signed_release:list releases from https://api.github.com/repos: Connection refused",
    ],
  ])("%s", async (_, message, shown) => {
    mocks.sshConnectAndPair.mockResolvedValueOnce({
      machine: null,
      tunnel: null,
      deploy: { status: "error", healthOk: false, message },
      fallbackToManualPair: false,
      fallbackReason: null,
    });
    render(<QuickSetupFlow open onOpenChange={vi.fn()} initialStep={1} />);

    fireEvent.click(await screen.findByTestId("quick-setup-pair-gpu-dev"));
    expect((await screen.findByRole("alert")).textContent).toBe(shown);
  });

  it("shows a clean optional empty state in Step 2 when ~/.ssh/config has no hosts", async () => {
    mocks.discoverSshConfigHosts.mockResolvedValue([]);
    render(<QuickSetupFlow open onOpenChange={vi.fn()} initialStep={1} />);

    expect(await screen.findByTestId("quick-setup-ssh-empty")).toBeTruthy();
    expect(screen.getByTestId("quick-setup-next").textContent).toContain("Skip fleet");
  });

  it("configures primary model, Lead+Sidekick loadout, and launches starter Swarm task in Step 3", async () => {
    const onOpenChange = vi.fn();
    const onCompleted = vi.fn();
    render(
      <QuickSetupFlow
        open
        onOpenChange={onOpenChange}
        onCompleted={onCompleted}
        initialStep={2}
      />,
    );

    // Pick primary model via ModelSelectionDialog.
    fireEvent.click(screen.getByTestId("quick-setup-model-picker"));
    expect(getPrefs().lastAgent).toBe("codex");
    expect(getPrefs().lastModel.codex).toBe("gpt-5.4");
    expect(getPrefs().lastEffort.codex).toBe("high");

    // Toggle Lead + Sidekick cost-saving loadout.
    fireEvent.click(screen.getByTestId("quick-setup-sidekick-toggle"));
    await waitFor(() => {
      expect(mocks.setSidekickSettings).toHaveBeenCalledWith(
        expect.objectContaining({
          enabled: true,
          activeProfileId: "codex-fast",
        }),
      );
    });

    // 1-click starter Swarm launch completes onboarding and pre-seeds /swarm.
    await screen.findByTestId("quick-setup-found-repos");
    fireEvent.click(screen.getByTestId("quick-setup-launch-swarm"));

    expect(getPrefs().onboardingStatus).toBe("completed");
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onCompleted).toHaveBeenCalledTimes(1);
    expect(mocks.openNewSessionWithPrompt).toHaveBeenCalledWith(STARTER_SWARM_PROMPT, {
      projectPath: "/tmp/starter-app",
    });
  });

  it("persists dismissed status when user skips setup so returning users are never nagged", () => {
    const onOpenChange = vi.fn();
    render(<QuickSetupFlow open onOpenChange={onOpenChange} />);

    fireEvent.click(screen.getByTestId("quick-setup-skip"));
    expect(getPrefs().onboardingStatus).toBe("dismissed");
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("persists completed status when user finishes setup on Step 3", () => {
    const onOpenChange = vi.fn();
    render(<QuickSetupFlow open onOpenChange={onOpenChange} initialStep={2} />);

    fireEvent.click(screen.getByTestId("quick-setup-finish"));
    expect(getPrefs().onboardingStatus).toBe("completed");
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});
