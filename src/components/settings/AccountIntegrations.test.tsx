import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountGithubIdentity, AccountStatus, LinearStatus } from "@/lib/api";
import { GITHUB_CREATE_PAT_URL, validateGitHubPatFormat } from "./GitHubSignInSheet";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  openExternalWebUrl: vi.fn(async () => {}),
  onAccountStatus: null as ((event: { payload: AccountStatus }) => void) | null,
  onLinearStatus: null as ((event: { payload: LinearStatus }) => void) | null,
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (event: string, receive: (ev: { payload: unknown }) => void) => {
    if (event === "account_status") mocks.onAccountStatus = receive as typeof mocks.onAccountStatus;
    if (event === "linear_status") mocks.onLinearStatus = receive as typeof mocks.onLinearStatus;
    return () => {};
  },
}));
vi.mock("@/lib/externalUrl", () => ({ openExternalWebUrl: mocks.openExternalWebUrl }));
vi.mock("@/lib/pairing", () => ({
  usePairing: () => ({ status: { relay: { phase: "off" }, host: null, accountListing: { state: "off" } } }),
}));
vi.mock("./MachineNameSettings", () => ({ MachineNameSettings: () => null }));
vi.mock("./WorkStatusSettings", () => ({ WorkStatusSettings: () => null }));
vi.mock("./DataPrivacySettings", () => ({ DataPrivacySettings: () => null }));

const { AccountTab } = await import("./AccountTab");
const { IntegrationsTab } = await import("./SettingsSections");
const { bootAccount } = await import("@/lib/account");

function signedIn(): AccountStatus {
  return {
    state: "signed-in",
    identity: { name: "Paresh Dudhat", email: "paresh@procyonlabs.io", organization: "Procyon Labs", organizationId: "org-1" },
    context: { account: "acc-1", scope: "scope-1", revision: "scope-1:1" },
    organizations: [{ id: "org-1", name: "Procyon Labs", role: "owner", isPersonal: false }],
    expiresAt: null,
    lastError: null,
  };
}

function signedOut(): AccountStatus {
  return {
    state: "signed-out",
    identity: null,
    context: null,
    organizations: [],
    expiresAt: null,
    lastError: null,
  };
}

let accountStatus: AccountStatus = signedIn();
let githubIdentity: AccountGithubIdentity;
let linearStatus: LinearStatus;

beforeAll(async () => {
  mocks.invoke.mockImplementation(async (command: string) => (command === "account_status" ? accountStatus : undefined));
  await bootAccount();
});

beforeEach(() => {
  accountStatus = signedIn();
  githubIdentity = {
    login: "pareshd",
    source: "gh",
    scopes: ["repo", "read:org", "workflow"],
    patConfigured: false,
    patKind: null,
    ghInstalled: true,
    ghLogin: "pareshd",
    hostname: "github.com",
  };
  linearStatus = {
    connected: true,
    method: "oauth",
    viewer: "Paresh",
    workspace: "Procyon Labs",
    scopes: ["read", "write", "issues:create"],
    hasApiKey: false,
    connecting: false,
    lastError: null,
  };
  mocks.openExternalWebUrl.mockClear();
  mocks.invoke.mockReset().mockImplementation(async (command: string, args?: Record<string, unknown>) => {
    switch (command) {
      case "account_status":
        return accountStatus;
      case "phase2_desktop_contracts_available":
        return false;
      case "github_account_identity":
        return githubIdentity;
      case "gh_connection_status":
        return { state: "connected", details: null, hostname: "github.com" };
      case "github_pat_set": {
        githubIdentity = {
          ...githubIdentity,
          login: "work-bot",
          source: "pat",
          scopes: [],
          patConfigured: true,
          patKind: "fine-grained",
        };
        return { configured: true, login: "work-bot", scopes: [], tokenKind: "fine-grained" };
      }
      case "github_pat_remove": {
        githubIdentity = {
          ...githubIdentity,
          login: "pareshd",
          source: "gh",
          scopes: ["repo", "read:org", "workflow"],
          patConfigured: false,
          patKind: null,
        };
        return { configured: false, login: null, scopes: [], tokenKind: null };
      }
      case "linear_status":
        return linearStatus;
      case "linear_oauth_start":
        linearStatus = { ...linearStatus, connecting: true };
        return linearStatus;
      case "linear_oauth_refresh":
        return linearStatus;
      case "linear_oauth_disconnect":
        linearStatus = { connected: false, method: null, viewer: null, workspace: null, scopes: [], hasApiKey: false, connecting: false, lastError: null };
        return linearStatus;
      case "linear_set_api_key": {
        const key = String(args?.key ?? "");
        linearStatus = key
          ? { connected: true, method: "api_key", viewer: "Paresh", workspace: null, scopes: [], hasApiKey: true, connecting: false, lastError: null }
          : { connected: false, method: null, viewer: null, workspace: null, scopes: [], hasApiKey: false, connecting: false, lastError: null };
        return linearStatus;
      }
      case "port_forwarding_settings_get":
        return { strategy: "same", rangeFrom: 20000, rangeTo: 29999, oneWorkspaceAtATime: true, fixedMappings: [] };
      default:
        return undefined;
    }
  });
  act(() => mocks.onAccountStatus?.({ payload: accountStatus }));
});

afterEach(cleanup);

describe("PRO-161 & PRO-260: Account identity card, GitHub PAT, and Linear OAuth", () => {
  it("shows initials, display name, email, and GitHub username on the Account card", async () => {
    render(<AccountTab />);
    const card = screen.getByTestId("account-identity");
    expect(within(card).getByText("PD")).toBeTruthy();
    expect(within(card).getByText("Paresh Dudhat")).toBeTruthy();
    expect(within(card).getByText("paresh@procyonlabs.io")).toBeTruthy();
    const ghBadge = await within(card).findByTestId("account-github-identity");
    expect(ghBadge.textContent).toContain("GitHub");
    expect(ghBadge.textContent).toContain("pareshd");
  });

  it("keeps GitHub and Linear rows visible and connected when signed out of TerminalX (09.41)", async () => {
    accountStatus = signedOut();
    act(() => mocks.onAccountStatus?.({ payload: accountStatus }));
    render(<IntegrationsTab />);
    expect(await screen.findByText(/Signed in as pareshd/)).toBeTruthy();
    expect(await screen.findByText(/Connected with OAuth to Procyon Labs/)).toBeTruthy();
  });

  it("validates GitHub PAT format, saves token to Keychain, shows token account, and restores gh on removal", async () => {
    expect(validateGitHubPatFormat("bad_token")).toMatch(/github_pat_ or ghp_/);
    expect(validateGitHubPatFormat("ghp_short")).toMatch(/incomplete/);
    expect(validateGitHubPatFormat("github_pat_11ABCDEFG0123456789_abcdefghijklmnop")).toBeNull();

    render(<IntegrationsTab />);
    const ghRow = await screen.findByTestId("account-github-row");
    fireEvent.click(within(ghRow).getByRole("button", { name: "Manage" }));

    const sheet = await screen.findByTestId("github-sign-in-sheet");
    expect(within(sheet).getByText(/Choose how TerminalX signs in to GitHub/)).toBeTruthy();
    expect(within(sheet).getByTestId("github-sheet-summary").textContent).toContain("Signed in as pareshd · scopes repo, read:org, workflow");

    fireEvent.click(within(sheet).getByRole("button", { name: /Create token/ }));
    expect(mocks.openExternalWebUrl).toHaveBeenCalledWith(GITHUB_CREATE_PAT_URL);

    // Invalid PAT is rejected locally without invoking native save.
    const patInput = within(sheet).getByLabelText("GitHub personal access token");
    fireEvent.change(patInput, { target: { value: "not_a_token" } });
    fireEvent.click(within(sheet).getByRole("button", { name: "Save token" }));
    expect(within(sheet).getByRole("alert").textContent).toMatch(/github_pat_ or ghp_/);
    expect(mocks.invoke).not.toHaveBeenCalledWith("github_pat_set", expect.anything());

    // Valid fine-grained PAT saves, shows its account, and updates the Account card.
    const validPat = "github_pat_11VALIDTOKEN0123456789_ABCDEFGHIJKLMN";
    fireEvent.change(patInput, { target: { value: validPat } });
    fireEvent.click(within(sheet).getByRole("button", { name: "Save token" }));

    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("github_pat_set", { token: validPat }));
    expect(await within(sheet).findByTestId("github-pat-account")).toBeTruthy();
    expect(within(sheet).getByTestId("github-pat-account").textContent).toContain("work-bot");
    await waitFor(() => expect(ghRow.textContent).toContain("Signed in as work-bot, with a personal access token"));

    // Removing restores gh login.
    fireEvent.click(within(sheet).getByRole("button", { name: /Remove token/ }));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("github_pat_remove"));
    await waitFor(() => expect(ghRow.textContent).toContain("Signed in as pareshd, with the GitHub CLI"));
  });

  it("shows Linear OAuth workspace and scopes in Manage, revokes on Disconnect, and offers Switch to OAuth for API keys", async () => {
    render(<IntegrationsTab />);
    const linearRow = await screen.findByTestId("linear-row-connections");
    expect(await within(linearRow).findByText(/Connected with OAuth to Procyon Labs/)).toBeTruthy();

    fireEvent.click(within(linearRow).getByRole("button", { name: "Manage" }));
    const dialog = await screen.findByTestId("linear-manage-dialog");
    expect(within(dialog).getByText("Procyon Labs")).toBeTruthy();
    expect(within(dialog).getByText("read, write, issues:create")).toBeTruthy();

    fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("linear_oauth_disconnect", { clearApiKey: true }));
    await waitFor(() => expect(within(linearRow).getByRole("button", { name: "Connect Linear" })).toBeTruthy());

    // Use an API key instead, then verify Switch to OAuth is offered.
    fireEvent.click(within(linearRow).getByRole("button", { name: "Use an API key instead" }));
    fireEvent.change(within(linearRow).getByLabelText("Linear API key"), { target: { value: "lin_api_test_key_1234567890" } });
    fireEvent.click(within(linearRow).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(within(linearRow).getByRole("button", { name: "Switch to OAuth" })).toBeTruthy());

    fireEvent.click(within(linearRow).getByRole("button", { name: "Switch to OAuth" }));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("linear_oauth_start"));
  });

  it("keeps GitHub and Linear off Account, which links to their one page", async () => {
    render(<AccountTab />);
    expect(within(screen.getByRole("region", { name: "Connections" })).getByRole("button", { name: "Open connections" })).toBeTruthy();
    expect(screen.queryByTestId("account-github-row")).toBeNull();
    expect(screen.queryByTestId("linear-row-account")).toBeNull();
    await act(async () => {});
  });

  it("surfaces Linear OAuth row in Settings → Connections → Accounts (09.24)", async () => {
    render(<IntegrationsTab />);
    const row = await screen.findByTestId("linear-row-connections");
    expect(await within(row).findByText(/Connected with OAuth to Procyon Labs/)).toBeTruthy();
    expect(within(row).getByRole("button", { name: "Manage" })).toBeTruthy();
  });

  it("shows the GitLab CLI's sign-in only while Settings → Experimental → GitLab is on", async () => {
    const { noteExperimentalSettings } = await import("@/lib/experimentalSettings");
    const original = mocks.invoke.getMockImplementation()!;
    let glab = { state: "signed_out", details: "Sign in to GitLab with glab auth login.", hostname: "" } as { state: string; details: string | null; hostname: string; account?: string };
    mocks.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => command === "glab_connection_status" ? glab : original(command, args));
    render(<IntegrationsTab />);
    await screen.findByTestId("linear-row-connections");
    expect(screen.queryByText("GitLab")).toBeNull();
    expect(mocks.invoke).not.toHaveBeenCalledWith("glab_connection_status");
    cleanup();

    act(() => noteExperimentalSettings({ nativeCodex: false, gitlab: true }));
    try {
      render(<IntegrationsTab />);
      expect(await screen.findByRole("heading", { name: "Sign in to GitLab to see merge requests" })).toBeTruthy();
      expect(screen.getAllByText("glab auth login").length).toBeGreaterThan(0);
      glab = { state: "connected", details: null, hostname: "", account: "kim" };
      fireEvent.click(within(screen.getByRole("region", { name: "GitLab connection" })).getByRole("button", { name: "Check again" }));
      expect(await screen.findByText("GitLab signed in as kim")).toBeTruthy();
    } finally {
      act(() => noteExperimentalSettings({ nativeCodex: false, gitlab: false }));
    }
  });
});
