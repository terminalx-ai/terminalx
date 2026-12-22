import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HarnessInfo, Project } from "@/types/session";
import { OnboardingChecklist } from "./OnboardingChecklist";

const mocks = vi.hoisted(() => ({
  store: {
    harnesses: [] as HarnessInfo[],
    projects: [] as Project[],
  },
  refreshHarnesses: vi.fn(async () => {}),
  checkAgentReadiness: vi.fn(),
  openLocalProject: vi.fn(),
  openProjectStart: vi.fn(),
  openRecentProject: vi.fn(),
  foundProjects: vi.fn(),
  computerPermissionStatus: vi.fn(),
  computerOpenPermission: vi.fn(),
  detectImportSources: vi.fn(),
  listImportDomains: vi.fn(),
  profiles: vi.fn(),
  startAgentSetup: vi.fn(async () => {}),
  discoverSshConfigHosts: vi.fn(),
}));

vi.mock("@/lib/sessions", () => ({
  useSessionStore: () => mocks.store,
  refreshHarnesses: mocks.refreshHarnesses,
}));

vi.mock("@/lib/agentReadiness", () => ({
  checkAgentReadiness: mocks.checkAgentReadiness,
}));

vi.mock("@/lib/agentSetupFlow", () => ({
  startAgentSetup: mocks.startAgentSetup,
}));

vi.mock("@/lib/sshConfigDiscovery", () => ({
  discoverSshConfigHosts: mocks.discoverSshConfigHosts,
}));

vi.mock("@/lib/projectStart", () => ({
  openLocalProject: mocks.openLocalProject,
  openProjectStart: mocks.openProjectStart,
  openRecentProject: mocks.openRecentProject,
  projectStart: {
    found: mocks.foundProjects,
  },
}));

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      computerPermissionStatus: mocks.computerPermissionStatus,
      computerOpenPermission: mocks.computerOpenPermission,
    },
    browser: {
      ...actual.browser,
      detectImportSources: mocks.detectImportSources,
      listImportDomains: mocks.listImportDomains,
      profiles: mocks.profiles,
    },
  };
});

const caps = { images: true, steer: true, permissionModes: true, effort: true, slashCommands: true, atMentions: true, fork: true, resume: true };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.store.harnesses = [
    { id: "claude", name: "Claude Code", binary: "claude", available: true, installable: true, installHint: "", installUrl: "", caps },
    { id: "codex", name: "Codex", binary: "codex", available: true, installable: true, installHint: "", installUrl: "", caps },
  ];
  mocks.store.projects = [];
  mocks.checkAgentReadiness.mockImplementation(async (id: string) =>
    id === "claude"
      ? { state: "ready", checkedAt: "2026-12-08T00:00:00Z", version: "1.0.0" }
      : { state: "signed_out", checkedAt: "2026-12-08T00:00:00Z", version: "1.0.0" },
  );
  mocks.foundProjects.mockResolvedValue([
    { path: "/tmp/acme", name: "acme", agents: ["claude"] },
  ]);
  mocks.openLocalProject.mockResolvedValue({ path: "/tmp/picked", name: "picked" });
  mocks.openRecentProject.mockResolvedValue({ path: "/tmp/acme", name: "acme" });
  mocks.computerPermissionStatus.mockResolvedValue({
    platform: "macos",
    helperAppPath: "/Applications/TerminalX.app",
    helperUnavailableReason: null,
    permissions: [
      { id: "accessibility", status: "not-granted" },
      { id: "screenshots", status: "granted" },
    ],
  });
  mocks.detectImportSources.mockResolvedValue([]);
  mocks.listImportDomains.mockResolvedValue([]);
  mocks.profiles.mockResolvedValue([{ id: "default", label: "Default", created: "" }]);
  mocks.discoverSshConfigHosts.mockResolvedValue([]);
});

afterEach(cleanup);

describe("OnboardingChecklist", () => {
  it("shows live agent readiness, detected repos, browser import, and macOS permissions", async () => {
    const onProjectChosen = vi.fn();
    render(<OnboardingChecklist onProjectChosen={onProjectChosen} />);

    await waitFor(() => {
      expect(screen.getByTestId("onboarding-step-agents").textContent).toContain("Claude Code ready to run.");
    });
    expect(screen.getByTestId("onboarding-step-agents").textContent).toContain("Codex");

    // Detected repo pill attaches and notifies host.
    const foundRepos = await screen.findByTestId("onboarding-found-repos");
    expect(foundRepos.textContent).toContain("acme");
    fireEvent.click(screen.getByRole("button", { name: "acme" }));
    await waitFor(() => expect(mocks.openRecentProject).toHaveBeenCalledWith("/tmp/acme"));
    expect(onProjectChosen).toHaveBeenCalledTimes(1);

    // macOS permission card offers Grant Accessibility since Screen Recording is already granted.
    const perms = await screen.findByTestId("onboarding-step-permissions");
    expect(perms.textContent).toContain("Grant Accessibility");
    expect(perms.textContent).not.toContain("Grant Screen Recording");
    fireEvent.click(screen.getByRole("button", { name: "Grant Accessibility" }));
    expect(mocks.computerOpenPermission).toHaveBeenCalledWith("accessibility");
  });

  it("opens the browser login import dialog from onboarding", async () => {
    render(<OnboardingChecklist />);
    const checklist = screen.getByTestId("onboarding-checklist");
    expect(checklist.querySelectorAll("select").length).toBe(0);
    expect(checklist.querySelectorAll('input[type="checkbox"]').length).toBe(0);

    const repoBtn = await screen.findByRole("button", { name: "acme" });
    expect(repoBtn.className).toContain("focus-visible:ring-inset");

    fireEvent.click(screen.getByTestId("onboarding-import-browser"));
    expect(await screen.findByTestId("browser-import-dialog")).toBeTruthy();
  });

  it("supports inline sign-in on signed-out agents, shows SSH host summary, and launches 60s guided flow", async () => {
    mocks.discoverSshConfigHosts.mockResolvedValue([
      { alias: "devbox", hostName: "10.0.0.10", user: "dev", port: 22 },
    ]);
    const onLaunchQuickSetup = vi.fn();
    render(<OnboardingChecklist onLaunchQuickSetup={onLaunchQuickSetup} />);

    const codexSignIn = await screen.findByTestId("onboarding-signin-codex");
    fireEvent.click(codexSignIn);
    expect(mocks.startAgentSetup).toHaveBeenCalledWith("codex", "login", { chain: false });

    const sshSummary = await screen.findByTestId("onboarding-ssh-summary");
    expect(sshSummary.textContent).toContain("1 SSH host found in ~/.ssh/config");

    fireEvent.click(screen.getByTestId("onboarding-open-quick-setup"));
    expect(onLaunchQuickSetup).toHaveBeenCalledTimes(1);
  });

  it("routes signed-out Antigravity sign-in into Agents settings (or Quick Setup) for full code exchange", async () => {
    mocks.store.harnesses = [
      { id: "antigravity", name: "Antigravity", binary: "agy", available: true, installable: false, installHint: "", installUrl: "", caps },
    ];
    mocks.checkAgentReadiness.mockResolvedValue({
      state: "signed_out",
      checkedAt: "2026-12-22T00:00:00Z",
      version: "1.0.0",
    });
    const onOpenAgentsSettings = vi.fn();
    render(<OnboardingChecklist onOpenAgentsSettings={onOpenAgentsSettings} />);

    const agySignIn = await screen.findByTestId("onboarding-signin-antigravity");
    fireEvent.click(agySignIn);
    expect(onOpenAgentsSettings).toHaveBeenCalledTimes(1);
  });
});
