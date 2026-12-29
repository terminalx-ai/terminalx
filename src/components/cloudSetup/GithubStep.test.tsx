import { cleanup, fireEvent, render as baseRender, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { githubConnectClockScenarios } from "@/lib/githubConnectClockScenarios";
import { organizationGithubApp, type GithubAppSummary } from "@/lib/organizationGithubApp";
import { organizationMembers } from "@/lib/organizationMembers";
import { newSetup } from "@/lib/organizationSetup";
import { GithubStep } from "./GithubStep";
import { TooltipProvider } from "@/components/ui/tooltip";

const render = (ui: Parameters<typeof baseRender>[0], options?: Parameters<typeof baseRender>[1]) => baseRender(ui, { wrapper: TooltipProvider, ...options });

vi.mock("@/lib/organizationGithubApp", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/organizationGithubApp")>()),
  organizationGithubApp: {
    summary: vi.fn(),
    connect: vi.fn(),
    attempt: vi.fn(),
    cancelAttempt: vi.fn(),
    repositories: vi.fn(),
    saveRepositories: vi.fn(),
    disconnect: vi.fn(),
    open: vi.fn(),
  },
}));

vi.mock("@/lib/organizationMembers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/organizationMembers")>()),
  organizationMembers: { list: vi.fn() },
}));

const api = vi.mocked(organizationGithubApp);
const members = vi.mocked(organizationMembers);

const summary = (): GithubAppSummary => ({
  configured: true,
  canManage: true,
  installUrl: "https://github.com/apps/terminalx/installations/new",
  installations: [],
  repositories: [],
  contextRevision: "rev-1",
});

const renderStep = async (onContinue = vi.fn()) => {
  render(
    <GithubStep
      organization={{ id: "org-1", name: "Team", role: "owner" }}
      record={{ ...newSetup("Team", "request-1"), organizationId: "org-1" }}
      onRecord={() => {}}
      accountEmail="admin@example.com"
      contextRevision="account-1"
      onContinue={onContinue}
      pollIntervalMs={5}
    />,
  );
  return screen.findByRole("button", { name: "Install the GitHub App" });
};

beforeEach(() => {
  vi.resetAllMocks();
  api.summary.mockResolvedValue(summary());
  api.open.mockResolvedValue(undefined);
  members.list.mockRejectedValue(new Error("unused"));
});
afterEach(cleanup);

it("says an attempt canceled on the confirmation page was canceled in the browser", async () => {
  api.connect.mockResolvedValue({ attemptId: "att_1", state: "waiting", browserOpened: true });
  api.attempt.mockResolvedValue({ attemptId: "att_1", state: "canceled", browserOpened: false });
  fireEvent.click(await renderStep());
  await screen.findByText(/Cancel was chosen on the TerminalX confirmation page in your browser/);
  expect(screen.queryByText("Connection canceled.")).toBeNull();
});

it("says why the desktop's cancel did not cancel", async () => {
  api.connect.mockResolvedValue({ attemptId: "att_1", state: "waiting", browserOpened: true });
  api.attempt.mockResolvedValue({ attemptId: "att_1", state: "waiting", browserOpened: false });
  api.cancelAttempt.mockResolvedValue({ attemptId: "att_1", state: "failed", errorCode: "github_installation_pending_approval", browserOpened: false });
  fireEvent.click(await renderStep());
  fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
  await screen.findByText(/for approval/);
  expect(screen.queryByText("Connection canceled.")).toBeNull();
});

it("shows Connection canceled. after the desktop's own cancel", async () => {
  api.connect.mockResolvedValue({ attemptId: "att_1", state: "waiting", browserOpened: true });
  api.attempt.mockResolvedValue({ attemptId: "att_1", state: "waiting", browserOpened: false });
  api.cancelAttempt.mockResolvedValue({ attemptId: "att_1", state: "canceled", browserOpened: false });
  fireEvent.click(await renderStep());
  fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
  await screen.findByText("Connection canceled.");
  expect(api.cancelAttempt).toHaveBeenCalledWith("att_1", "rev-1");
});

it("can resume the same attempt when GitHub leaves an installed account on its settings page", async () => {
  const resumeUrl = "https://github.com/login/oauth/authorize?client_id=Iv1&state=s";
  const onContinue = vi.fn();
  api.connect.mockResolvedValue({ attemptId: "att_1", state: "waiting", browserOpened: true, resumeUrl });
  api.attempt.mockResolvedValue({ attemptId: "att_1", state: "waiting", browserOpened: false });
  fireEvent.click(await renderStep(onContinue));
  await screen.findByRole("button", { name: "Cancel" });
  fireEvent.click(screen.getByRole("button", { name: "Connect existing installation" }));
  expect(api.open).toHaveBeenCalledWith(resumeUrl);
  expect(api.connect).toHaveBeenCalledTimes(1);
  const installation = {
    id: "ghinst_1", installationId: 42, accountLogin: "personal", accountType: "User", repositorySelection: "all", state: "connected", permissions: {},
  };
  api.summary.mockResolvedValue({ ...summary(), installations: [installation] });
  api.repositories.mockResolvedValue({ installation, repositories: [], missing: [], truncated: false });
  api.attempt.mockResolvedValue({ attemptId: "att_1", state: "connected", installation, browserOpened: false });
  await screen.findByRole("radio", { name: /^personal/ });
  // Connected, with no repository chosen: going on leaves the step for later.
  fireEvent.click(screen.getByRole("button", { name: "Do this later" }));
  expect(onContinue).toHaveBeenCalledExactlyOnceWith({ later: true });
});

describe("connect attempt clocks", () => {
  const globex = {
    id: "ghinst_2",
    installationId: 43,
    accountLogin: "globex",
    accountType: "Organization",
    repositorySelection: "selected",
    state: "connected",
    permissions: { contents: "write", metadata: "read" },
  };
  githubConnectClockScenarios({
    api,
    connected: {
      id: "ghinst_2",
      installationId: 43,
      accountLogin: "globex",
      accountType: "Organization",
      repositorySelection: "selected",
      state: "connected",
      permissions: { contents: "write", metadata: "read" },
    },
    summaryWith: (added) => ({ ...summary(), installations: [added] }),
    // Named by the login, then its repository count.
    shown: (accountLogin) => screen.queryByRole("radio", { name: (name) => name.startsWith(accountLogin) }),
    begin: async () => {
      // The step lists the repositories of the installation it selects once one is connected.
      api.repositories.mockResolvedValue({ installation: globex, repositories: [], truncated: false, missing: [] });
      fireEvent.click(await renderStep());
    },
  });
});
