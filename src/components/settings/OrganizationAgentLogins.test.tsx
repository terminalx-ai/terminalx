import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, type AccountStatus, type AgentLogin, type AgentLoginAffectedWorkspaces } from "@/lib/api";

// These cover the forms as macOS and Windows run them, where the secure system dialog exists.
const platformState = vi.hoisted(() => ({ secureDialog: true }));
vi.mock("@/lib/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platform")>()),
  get hasSecureDialog() { return platformState.secureDialog; },
}));
import { refreshCloudCatalog } from "@/lib/cloudCatalog";
import { openAgentLogins } from "@/lib/settingsLinks";
import { agentLoginConfigurerLeft, agentLoginMessage, agentLoginReach, agentLoginStatus, agentLoginUsable, codexSignInLine, connectedNotice, lentUntil, OrganizationAgentLogins, signInOutcome } from "./OrganizationAgentLogins";

const account = vi.hoisted(() => ({ status: {} as AccountStatus }));
vi.mock("@/lib/account", () => ({ useAccount: () => account, getAccount: () => account }));

vi.mock("@/lib/cloudCatalog", () => ({ refreshCloudCatalog: vi.fn(async () => undefined) }));

vi.mock("@/lib/api", () => ({
  api: {
    cloudAgentLogins: vi.fn(),
    cloudAgentLoginConnect: vi.fn(),
    cloudAgentLoginRemove: vi.fn(),
    cloudAgentLoginAffectedWorkspaces: vi.fn(),
    cloudAgentClaudeLoginStart: vi.fn(),
    cloudAgentClaudeLoginOpen: vi.fn(),
    cloudAgentClaudeLoginComplete: vi.fn(),
    cloudAgentClaudeLoginCancel: vi.fn(),
    cloudAgentCodexLoginStart: vi.fn(),
    cloudAgentCodexLoginOpen: vi.fn(),
    cloudAgentCodexLoginStatus: vi.fn(),
    cloudAgentCodexLoginCancel: vi.fn(),
    cloudWorkspacePreflight: vi.fn(),
  },
}));

let stored: AgentLogin[];
const login = (fields: Partial<AgentLogin>): AgentLogin => ({ provider: "claude", authKind: "oauth-credentials-json", fingerprint: "sha256:ab", version: 1, updatedAt: 1_790_000_000_000, state: "connected", sharedUse: "organization", ...fields });
const row = (agent: string) => screen.getAllByTestId("agent-login").find((item) => item.dataset.agent === agent)!;
const show = async () => {
  render(<OrganizationAgentLogins contextRevision="org-revision" organizationId="org-1" organizationName="Acme Robotics" />);
  await screen.findAllByTestId("agent-login");
};
const consent = (within_: HTMLElement) => within(within_).getAllByRole("checkbox").forEach((box) => fireEvent.click(box));

beforeEach(() => {
  vi.clearAllMocks();
  account.status = { state: "signed-out" } as AccountStatus;
  stored = [];
  vi.mocked(api.cloudAgentLogins).mockImplementation(async () => ({ credentials: structuredClone(stored) }));
});
afterEach(cleanup);

describe("organization API key disconnect preview", () => {
  const feature = "cloud.agent-logins.affected-workspaces.v1";
  const setReady = (orgId: string) => {
    account.status = {
      state: "signed-in",
      context: { revision: "org-revision" },
      phase2Readiness: { [orgId]: [feature] },
    } as AccountStatus;
    stored = [login({ authKind: "api-key", fingerprint: "sha256:0123456789abcdef" })];
  };
  const open = async () => {
    await show();
    fireEvent.click(within(row("claude")).getByRole("button", { name: "Disconnect" }));
    return screen.getByRole("dialog", { name: "Disconnect API key?" });
  };

  it("keeps the original confirmation for an organization without readiness", async () => {
    setReady("other-org");
    await show();
    fireEvent.click(within(row("claude")).getByRole("button", { name: "Disconnect" }));
    expect(within(row("claude")).getByTestId("agent-login-disconnect")).toBeTruthy();
    expect(api.cloudAgentLoginAffectedWorkspaces).not.toHaveBeenCalled();
  });

  it("blocks confirmation while loading, lists visible matches, and cancels without removing the key", async () => {
    setReady("org-1");
    let finish: (value: AgentLoginAffectedWorkspaces) => void = () => {};
    vi.mocked(api.cloudAgentLoginAffectedWorkspaces).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const dialog = within(await open());
    const confirm = dialog.getByRole("button", { name: "Disconnect key" });
    expect(confirm.hasAttribute("disabled")).toBe(true);
    expect(api.cloudAgentLoginAffectedWorkspaces).toHaveBeenCalledWith("claude", "org-revision", "org-1");
    await act(async () => finish({
      workspaces: [{ id: "ws-a", name: "API verification" }, { id: "ws-b", name: "Deployment tests" }],
      count: 2, hasMore: false, hasHidden: true,
    }));
    expect(dialog.getByText("2 running workspaces use this key.")).toBeTruthy();
    expect(dialog.getByText("API verification")).toBeTruthy();
    expect(dialog.getByText("Deployment tests")).toBeTruthy();
    expect(dialog.getByText(/Other running workspaces/)).toBeTruthy();
    expect(dialog.getByText(/Any keys saved on this device stay in place/)).toBeTruthy();
    expect(dialog.queryByText(/Keychain/)).toBeNull();
    expect(dialog.getByText("01234567…")).toBeTruthy();
    expect(confirm.hasAttribute("disabled")).toBe(false);
    fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(api.cloudAgentLoginRemove).not.toHaveBeenCalled();
  });

  it.each([false, true])("omits the count for no visible matches (hidden: %s)", async (hasHidden) => {
    setReady("org-1");
    vi.mocked(api.cloudAgentLoginAffectedWorkspaces).mockResolvedValueOnce({ workspaces: [], count: 0, hasMore: false, hasHidden });
    const dialog = within(await open());
    await waitFor(() => expect(dialog.getByRole("button", { name: "Disconnect key" }).hasAttribute("disabled")).toBe(false));
    expect(dialog.queryByText(/0 running workspaces/)).toBeNull();
    expect(!!dialog.queryByText(/Other running workspaces/)).toBe(hasHidden);
  });

  it("allows disconnect after a preview failure and reloads the row", async () => {
    setReady("org-1");
    vi.mocked(api.cloudAgentLoginAffectedWorkspaces).mockRejectedValueOnce({ code: "cloud_provider_unavailable" });
    vi.mocked(api.cloudAgentLoginRemove).mockImplementationOnce(async () => { stored = []; });
    const dialog = within(await open());
    expect(await dialog.findByRole("alert")).toBeTruthy();
    fireEvent.click(dialog.getByRole("button", { name: "Disconnect key" }));
    expect(api.cloudAgentLoginRemove).toHaveBeenCalledWith("claude", "org-revision", "org-1");
    await waitFor(() => expect(within(row("claude")).getByTestId("agent-login-status").textContent).toBe("Not connected"));
  });
});

describe("agent logins in Settings (PRO-79)", () => {
  it("lists each agent with its status, and what a member sees instead", async () => {
    stored = [login({ displayIdentity: "ada@example.com" }), login({ provider: "codex", authKind: "api-key", state: "revoked" })];
    await show();
    expect(within(row("claude")).getByTestId("agent-login-status").textContent).toMatch(/^Connected · subscription login · ada@example\.com · updated /);
    expect(within(row("codex")).getByTestId("agent-login-status").textContent).toMatch(/^Revoked \(API key\)/);
    expect(within(row("cursor")).getByTestId("agent-login-status").textContent).toBe("Not connected");
    // Claude Code's and Codex's sign-ins can be lent from this Mac; Cursor has none to lend.
    expect(within(row("cursor")).queryByRole("button", { name: /this computer/ })).toBeNull();
    expect(within(row("codex")).getByRole("button", { name: "Replace with this computer's Codex sign-in (temporary)" })).toBeTruthy();
    // A stored login is replaced, and the button says so.
    expect(within(row("claude")).getByRole("button", { name: "Replace with this computer's Claude Code sign-in (temporary)" })).toBeTruthy();
    expect(within(row("cursor")).queryByRole("button", { name: "Disconnect" })).toBeNull();
    expect(within(row("claude")).getByRole("button", { name: "Disconnect" })).toBeTruthy();
    cleanup();

    vi.mocked(api.cloudAgentLogins).mockRejectedValue({ code: "organization_admin_required" });
    render(<OrganizationAgentLogins contextRevision="org-revision" organizationId="org-1" />);
    expect((await screen.findByTestId("agent-logins-member")).textContent).toMatch(/owners and administrators connect agent logins/);
    expect(screen.queryAllByTestId("agent-login")).toHaveLength(0);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("asks to lend this Mac's Claude sign-in only after both consents, says what that means, and never holds the login itself", async () => {
    vi.mocked(api.cloudAgentLoginConnect).mockImplementation(async () => {
      stored = [login({})];
      return stored[0]!;
    });
    await show();
    fireEvent.click(within(row("claude")).getByRole("button", { name: "Lend this computer's Claude Code sign-in (temporary)" }));
    const panel = within(row("claude")).getByTestId("agent-login-consent");
    // Nothing is stored yet: there is nothing to replace and no such choice.
    expect(within(panel).queryByTestId("agent-login-replace")).toBeNull();
    // What is shared, who can use it, how to revoke it.
    expect(panel.textContent).toContain("lend its short-lived access token to Acme Robotics");
    expect(panel.textContent).toContain("The refresh token stays on this computer");
    expect(panel.textContent).toContain("a confirmation from the app names the organization, the account and the expiry");
    expect(panel.textContent).toContain("every member's cloud workspaces of Acme Robotics");
    expect(panel.textContent).toContain("anyone who can drive a workspace can read it");
    // What Disconnect does is what the service does (#450): it reaches running workspaces too.
    expect(panel.textContent).toContain("That reaches every workspace of Acme Robotics, running ones included");
    expect(panel.textContent).not.toContain("refuses while a workspace of the organization still uses the login");
    expect(panel.textContent).not.toMatch(/stop receiving it at once|does not change the login/);
    const go = within(panel).getByRole("button", { name: "Read this computer's sign-in and confirm" });
    expect(go.hasAttribute("disabled")).toBe(true);
    fireEvent.click(within(panel).getAllByRole("checkbox")[0]!);
    expect(go.hasAttribute("disabled")).toBe(true);
    expect(api.cloudAgentLoginConnect).not.toHaveBeenCalled();
    fireEvent.click(within(panel).getAllByRole("checkbox")[1]!);
    fireEvent.click(go);
    await waitFor(() => expect(screen.getByTestId("agent-logins-notice").textContent).toContain("Claude Code is connected"));
    // The page names the source and the consent; the login is read by the app, not passed through here.
    expect(api.cloudAgentLoginConnect).toHaveBeenCalledWith("claude", "local-login", { contextRevision: "org-revision", organizationSharing: true, machineInstallation: true, replaceExisting: false, organizationId: "org-1" });
    expect(within(row("claude")).getByTestId("agent-login-status").textContent).toMatch(/^Connected/);
    expect(document.querySelector('input[type="text"], input[type="password"], textarea')).toBeNull();
    expect(refreshCloudCatalog).toHaveBeenCalledWith("org-1");
  });

  it("keeps a successful login when the workspace catalog refresh fails", async () => {
    vi.mocked(refreshCloudCatalog).mockRejectedValueOnce(new Error("offline"));
    vi.mocked(api.cloudAgentLoginConnect).mockImplementation(async () => {
      stored = [login({})];
      return stored[0]!;
    });
    await show();
    fireEvent.click(within(row("claude")).getByRole("button", { name: "Lend this computer's Claude Code sign-in (temporary)" }));
    consent(within(row("claude")).getByTestId("agent-login-consent"));
    fireEvent.click(within(row("claude")).getByRole("button", { name: "Read this computer's sign-in and confirm" }));
    await waitFor(() => expect(screen.getByTestId("agent-logins-notice").textContent).toContain("Claude Code is connected"));
    expect(refreshCloudCatalog).toHaveBeenCalledWith("org-1");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("connects with an API key through the secure dialog, and a second open starts unconsented", async () => {
    vi.mocked(api.cloudAgentLoginConnect).mockRejectedValueOnce({ code: "cloud_provider_entry_cancelled" });
    await show();
    fireEvent.click(within(row("cursor")).getByRole("button", { name: "Connect with an API key" }));
    consent(within(row("cursor")).getByTestId("agent-login-consent"));
    fireEvent.click(within(row("cursor")).getByRole("button", { name: "Enter the key" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Key entry canceled");
    expect(api.cloudAgentLoginConnect).toHaveBeenCalledWith("cursor", "api-key", expect.objectContaining({ organizationSharing: true, machineInstallation: true }));
    expect(refreshCloudCatalog).not.toHaveBeenCalled();
    // The consent does not carry over to the next try.
    await waitFor(() => expect(within(row("cursor")).getByRole("button", { name: "Enter the key" }).hasAttribute("disabled")).toBe(true));
  });

  it("says in words why a login was not stored", async () => {
    await show();
    const failWith = async (code: string, text: RegExp) => {
      vi.mocked(api.cloudAgentLoginConnect).mockRejectedValueOnce({ code });
      fireEvent.click(within(row("claude")).getByRole("button", { name: "Lend this computer's Claude Code sign-in (temporary)" }));
      consent(within(row("claude")).getByTestId("agent-login-consent"));
      fireEvent.click(within(row("claude")).getByRole("button", { name: "Read this computer's sign-in and confirm" }));
      await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(text));
    };
    await failWith("cloud_agent_local_login_not_found", /No login for this agent was found on this computer/);
    await failWith("cloud_agent_local_login_denied", /access to it was not allowed\. Nothing was sent/);
    await failWith("cloud_agent_local_login_cancelled", /Canceled in the confirmation\. Nothing was sent/);
    await failWith("cloud_agent_local_login_expired", /has expired or is about to/);
    await failWith("cloud_workspace_credential_invalid", /provider did not accept that login/);
    await failWith("organization_admin_required", /Only an organization owner or administrator/);
    await failWith("something_new", /could not be confirmed/);
    expect(screen.getByRole("alert").textContent).not.toContain("something_new");
  });

  it("disconnects only after the confirmation, for the organization on screen", async () => {
    stored = [login({})];
    vi.mocked(api.cloudAgentLoginRemove).mockImplementation(async () => {
      stored = [];
    });
    await show();
    fireEvent.click(within(row("claude")).getByRole("button", { name: "Disconnect" }));
    expect(api.cloudAgentLoginRemove).not.toHaveBeenCalled();
    const confirm = within(row("claude")).getByTestId("agent-login-disconnect");
    // #450: a running workspace does not stop a disconnect, and the text no longer says it does.
    expect(confirm.textContent).toContain("Disconnect Claude Code from Acme Robotics?");
    expect(confirm.textContent).toContain("This reaches every workspace of Acme Robotics, running ones included");
    expect(confirm.textContent).toContain("The service refuses only while a workspace that was created with this very login chosen for it still exists");
    expect(confirm.textContent).not.toContain("refuses while a workspace of the organization still uses the login");
    fireEvent.click(within(confirm).getByRole("button", { name: "Disconnect Claude Code" }));
    await waitFor(() => expect(within(row("claude")).getByTestId("agent-login-status").textContent).toBe("Not connected"));
    expect(api.cloudAgentLoginRemove).toHaveBeenCalledWith("claude", "org-revision", "org-1");
    expect(refreshCloudCatalog).toHaveBeenCalledWith("org-1");
  });

  it("says why a disconnect was refused for a workspace created with this login chosen for it, and keeps it listed", async () => {
    stored = [login({ displayIdentity: "ada@example.com" })];
    vi.mocked(api.cloudAgentLoginRemove).mockRejectedValue({ code: "cloud_workspace_credential_in_use" });
    await show();
    fireEvent.click(within(row("claude")).getByRole("button", { name: "Disconnect" }));
    fireEvent.click(within(row("claude")).getByRole("button", { name: "Disconnect Claude Code" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/a workspace that was created with this very login chosen for it still exists\. Delete or archive that workspace first\. Nothing was changed\./);
    expect(within(row("claude")).getByTestId("agent-login-status").textContent).toMatch(/^Connected/);
  });

  // #450: the server marks a subscription login whose configurer no longer manages the organization; the row said nothing.
  it("flags a login whose configurer has left, with what it means and what to do", async () => {
    stored = [login({ displayIdentity: "ada@example.com", configurerLeft: true }), login({ provider: "codex", authKind: "api-key" })];
    await show();
    const flag = within(row("claude")).getByTestId("agent-login-configurer-left");
    expect(flag.textContent).toBe(
      "The person who connected this login is no longer an owner or admin of Acme Robotics. It keeps working, on their subscription. To take it over, log in with Claude again: that replaces it with a login of your own.",
    );
    expect(within(row("claude")).getByTestId("agent-login-status").textContent).toMatch(/^Connected · subscription login · ada@example\.com/);
    expect(within(row("codex")).queryByTestId("agent-login-configurer-left")).toBeNull();
    cleanup();
    stored = [login({ provider: "codex", displayIdentity: "ada@example.com", configurerLeft: true })];
    await show();
    expect(within(row("codex")).getByTestId("agent-login-configurer-left").textContent).toContain("To take it over, log in with ChatGPT again: that replaces it with a login of your own.");
    expect(agentLoginConfigurerLeft(login({ configurerLeft: true }))).toBe(true);
    // Only a working login is flagged, and only on the service's word.
    expect(agentLoginConfigurerLeft(login({ configurerLeft: true, state: "revoked" }))).toBe(false);
    expect(agentLoginConfigurerLeft(login({}))).toBe(false);
    expect(agentLoginConfigurerLeft(undefined)).toBe(false);
  });

  // #450: a member saw the explanation and nothing about any agent.
  it("shows a member whether each agent has a login their workspaces can use, without identities or controls", async () => {
    vi.mocked(api.cloudAgentLogins).mockRejectedValue({ code: "organization_admin_required" });
    vi.mocked(api.cloudWorkspacePreflight).mockImplementation(async (_repositories, _org, agent) => ({
      ready: agent === "claude",
      checks:
        agent === "cursor-agent"
          ? []
          : [{ kind: "agent-credential", cloneUrl: null, agent, status: agent === "claude" ? "verified" : "failed", errorCode: agent === "claude" ? null : "cloud_workspace_agent_credential_required", retryable: false }],
    }));
    render(<OrganizationAgentLogins contextRevision="org-revision" organizationId="org-1" organizationName="Acme Robotics" />);
    await screen.findByTestId("agent-logins-member");
    await waitFor(() => expect(screen.getAllByTestId("agent-login-member-status")).toHaveLength(3));
    const status = (agent: string) => screen.getAllByTestId("agent-login-member-status").find((item) => item.dataset.agent === agent)!.textContent;
    expect(status("claude")).toBe("Claude Code: a login your workspaces can use is connected.");
    expect(status("codex")).toBe("Codex: no login your workspaces can use. Either none is connected, or the one stored is limited to workspaces only owners and admins can drive.");
    // A server that does not answer per agent says nothing, and neither does the row.
    expect(status("cursor")).toBe("Cursor: the service did not say.");
    expect(api.cloudWorkspacePreflight).toHaveBeenCalledWith([], "org-1", "cursor-agent");
    expect(screen.queryAllByTestId("agent-login")).toHaveLength(0);
    expect(screen.queryByRole("button", { name: /Disconnect|Connect|Log in/ })).toBeNull();
  });

  it("comes into view when a message elsewhere sent the person here", async () => {
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    stored = [login({})];
    await show();
    expect(scrolled).not.toHaveBeenCalled();
    cleanup();
    openAgentLogins("org-1");
    await show();
    expect(scrolled).toHaveBeenCalled();
    expect(scrolled.mock.contexts.at(-1)).toBe(screen.getByTestId("agent-logins"));
  });

  // #667, terminalx-saas #241: the provider no longer accepts a stored login.
  it("shows a login its provider refused as Sign-in required, never as Connected, with the way to sign in again", async () => {
    const refused = login({ provider: "codex", state: "sign-in-required", displayIdentity: "ada@example.com" });
    const status = agentLoginStatus(refused);
    expect(status.warn).toBe(true);
    expect(status.text).toMatch(/^Sign-in required \(subscription login · ada@example\.com\): the provider no longer accepts it/);
    expect(status.text).toContain("Sign in again to use this agent again.");
    expect(status.text).not.toContain("Connected");
    expect(agentLoginStatus(login({ authKind: "api-key", state: "sign-in-required" })).text).toContain("Replace it with a working key");
    expect(agentLoginUsable(refused)).toBe(false);

    stored = [refused];
    await show();
    expect(within(row("codex")).getByTestId("agent-login-status").textContent).toContain("Sign-in required");
    expect(within(row("codex")).getByRole("button", { name: "Sign in again with ChatGPT" })).toBeTruthy();
  });

  it("opens the agent's sign-in, at its consent, when a tab whose login was refused sent the person here", async () => {
    stored = [login({ provider: "codex", state: "sign-in-required" })];
    openAgentLogins("org-1", "codex");
    await show();
    const panel = await waitFor(() => within(row("codex")).getByTestId("agent-login-consent"));
    // Nothing starts by itself: the consents and the replace choice are still the person's to give.
    expect(within(panel).getByRole("button", { name: "Get a code to sign in with ChatGPT" }).hasAttribute("disabled")).toBe(true);
    expect(within(panel).getAllByRole("checkbox").every((box) => !(box as HTMLInputElement).checked)).toBe(true);
    expect(api.cloudAgentCodexLoginStart).not.toHaveBeenCalled();
    // Once: a page opened again by hand opens nothing.
    cleanup();
    await show();
    expect(within(row("codex")).queryByTestId("agent-login-consent")).toBeNull();
  });

  // Review of #293: lending a sign-in silently replaced a working API key.
  it("replaces a stored login only by an explicit choice that says what stops working", async () => {
    stored = [login({ authKind: "api-key" })];
    vi.mocked(api.cloudAgentLoginConnect).mockResolvedValue(login({}));
    await show();
    fireEvent.click(within(row("claude")).getByRole("button", { name: "Replace with this computer's Claude Code sign-in (temporary)" }));
    const panel = within(row("claude")).getByTestId("agent-login-consent");
    const choice = within(panel).getByTestId("agent-login-replace");
    expect(choice.textContent).toContain("Replace the API key now stored for Claude Code.");
    expect(choice.textContent).toContain("When the lent sign-in expires, Claude Code agents in every workspace of Acme Robotics stop until a login is connected again.");
    const go = within(panel).getByRole("button", { name: "Read this computer's sign-in and confirm" });
    // Both consents without the replace choice: still not enough.
    const boxes = within(panel).getAllByRole("checkbox");
    expect(boxes).toHaveLength(3);
    fireEvent.click(boxes[1]!);
    fireEvent.click(boxes[2]!);
    expect(go.hasAttribute("disabled")).toBe(true);
    fireEvent.click(boxes[0]!);
    fireEvent.click(go);
    await waitFor(() => expect(api.cloudAgentLoginConnect).toHaveBeenCalledWith("claude", "local-login", expect.objectContaining({ replaceExisting: true })));
  });

  // Review of #293: the row said Connected after the lent sign-in had expired.
  it("says who a restricted login reaches by who can drive, as the service decides it", () => {
    expect(agentLoginStatus(login({ sharedUse: "managers" })).text).toContain(" · only workspaces that nobody but owners and admins can drive · ");
    expect(agentLoginStatus(login({ sharedUse: "managers" })).text).not.toContain("created by");
  });

  // Review of #429: the app sent `sharedUse: organization` with every sign-in and said "every member's" in every
  // dialog. It now sends no scope (nobody chooses one here), so the service keeps a replaced login's; the text follows.
  describe("who a login will reach", () => {
    const text = (reach: ReturnType<typeof agentLoginReach>) => `${reach.lead}${reach.who}${reach.tail}`;

    it("is the service's default for a first login, the stored scope for the same kind, and no wider for another kind", () => {
      expect(text(agentLoginReach(undefined, "oauth-credentials-json", "Acme"))).toBe("By default, agents in every member's cloud workspaces of Acme may run on this login.");
      expect(agentLoginReach(login({ state: "disconnected", sharedUse: "managers" }), "oauth-credentials-json", "Acme").rule).toBe("default");

      const narrowed = agentLoginReach(login({ sharedUse: "managers" }), "oauth-credentials-json", "Acme");
      expect(text(narrowed)).toBe("This keeps who can use the login now: only workspaces that nobody but owners and admins can drive in Acme.");
      expect(text(narrowed)).not.toMatch(/every member|by default/i);
      expect(text(agentLoginReach(login({ sharedUse: "organization" }), "oauth-credentials-json", "Acme"))).toBe("This keeps who can use the login now: agents in every member's cloud workspaces of Acme.");
      // A revoked login is still the stored one; an older server names no scope; an unknown scope is not described.
      expect(agentLoginReach(login({ state: "revoked", sharedUse: "managers" }), "oauth-credentials-json", "Acme").rule).toBe("kept");
      expect(text(agentLoginReach(login({ sharedUse: undefined }), "oauth-credentials-json", "Acme"))).toContain("every member's");
      expect(text(agentLoginReach(login({ sharedUse: "teams" }), "oauth-credentials-json", "Acme"))).not.toContain("every member");
      // Another kind of login never reaches more than the stored one, and may reach fewer (the service's default for
      // its kind can be narrower). It is not described as a first login, and the row is where to see what was stored.
      for (const [was, becomes] of [["oauth-credentials-json", "api-key"], ["api-key", "oauth-credentials-json"]] as const) {
        const narrowedOther = agentLoginReach(login({ authKind: was, sharedUse: "managers" }), becomes, "Acme");
        expect(narrowedOther.rule).toBe("no-wider");
        expect(text(narrowedOther)).toBe("This keeps who can use the login now, or fewer: at most workspaces that nobody but owners and admins can drive in Acme.");
        expect(text(narrowedOther)).not.toMatch(/every member|by default/i);
        expect(narrowedOther.note).toBe(" The row above says who the login reaches once it is stored.");
        const wideOther = agentLoginReach(login({ authKind: was, sharedUse: "organization" }), becomes, "Acme");
        expect(text(wideOther)).toBe("This keeps who can use the login now, or fewer: at most agents in every member's cloud workspaces of Acme.");
        expect(text(wideOther)).not.toMatch(/by default/i);
      }
      expect(text(agentLoginReach(login({ authKind: "api-key", sharedUse: "teams" }), "oauth-credentials-json", "Acme"))).toBe("This keeps who can use the login now, or fewer, as the account service has it for Acme.");
      expect(narrowed.note).toBe("");
    });

    it("does not claim every member when a managers-only login is replaced by logging in again", async () => {
      stored = [login({ sharedUse: "managers", displayIdentity: "ada@example.com" })];
      const started = { attemptId: "attempt_1", authorizeUrl: "https://claude.com/cai/oauth/authorize?state=s", expiresInSeconds: 600, opened: true };
      vi.mocked(api.cloudAgentClaudeLoginStart).mockResolvedValue(started);
      vi.mocked(api.cloudAgentClaudeLoginComplete).mockImplementation(async () => {
        stored = [login({ sharedUse: "managers", displayIdentity: "grace@example.com", version: 2 })];
        return { status: "complete", credential: stored[0] };
      });
      await show();
      fireEvent.click(within(row("claude")).getByRole("button", { name: "Replace by logging in with Claude" }));
      const panel = within(row("claude")).getByTestId("agent-login-consent");
      expect(within(panel).getByTestId("agent-login-reach").textContent).toBe("This keeps who can use the login now: only workspaces that nobody but owners and admins can drive in Acme Robotics.");
      expect(panel.textContent).not.toContain("every member");
      consent(panel);
      fireEvent.click(within(panel).getByRole("button", { name: "Open Claude to sign in" }));
      fireEvent.click(within(await within(row("claude")).findByTestId("agent-login-code")).getByRole("button", { name: "Enter the code" }));
      // The consent carries no scope, so the app has none to send; the notice and the row say what the service kept.
      const agreed = { contextRevision: "org-revision", organizationSharing: true, machineInstallation: true, replaceExisting: true, organizationId: "org-1" };
      await waitFor(() => expect(api.cloudAgentClaudeLoginComplete).toHaveBeenCalledWith("attempt_1", agreed));
      await waitFor(() => expect(screen.getByTestId("agent-logins-notice").textContent).toBe("Claude Code is connected for this organization's cloud workspaces: only workspaces that nobody but owners and admins can drive. The account service keeps this login and renews it."));
      expect(within(row("claude")).getByTestId("agent-login-status").textContent).toContain("grace@example.com · only workspaces that nobody but owners and admins can drive");
      expect(refreshCloudCatalog).toHaveBeenCalledWith("org-1");
    });

    it("says the default as a default for a first login, and no wider for an API key over a narrowed subscription login", async () => {
      await show();
      fireEvent.click(within(row("cursor")).getByRole("button", { name: "Connect with an API key" }));
      expect(within(row("cursor")).getByTestId("agent-login-reach").textContent).toBe(
        "By default, agents in every member's cloud workspaces of Acme Robotics may run on this login. The account service decides this, and the row above says who the login reaches once it is stored.",
      );
      cleanup();
      stored = [login({ sharedUse: "managers" })];
      vi.mocked(api.cloudAgentLoginConnect).mockImplementation(async () => login({ authKind: "api-key", sharedUse: "managers" }));
      await show();
      fireEvent.click(within(row("claude")).getByRole("button", { name: "Replace with an API key" }));
      expect(within(row("claude")).getByTestId("agent-login-reach").textContent).toBe(
        "This keeps who can use the login now, or fewer: at most workspaces that nobody but owners and admins can drive in Acme Robotics. The row above says who the login reaches once it is stored.",
      );
      // Whatever the service answers is what the notice says.
      consent(within(row("claude")).getByTestId("agent-login-consent"));
      fireEvent.click(within(row("claude")).getByRole("button", { name: "Enter the key" }));
      await waitFor(() => expect(screen.getByTestId("agent-logins-notice").textContent).toBe("Claude Code is connected for this organization's cloud workspaces: only workspaces that nobody but owners and admins can drive."));
      expect(connectedNotice("Codex", login({}))).toBe("Codex is connected for this organization's cloud workspaces.");
      expect(connectedNotice("Codex", undefined)).toBe("Codex is connected for this organization's cloud workspaces.");
    });
  });

  it("shows a lent sign-in's expiry as a time, and Expired once it has passed", () => {
    const lent = login({ displayIdentity: "ada@example.com · lent until 2026-10-03T21:40:00Z" });
    const at = Date.parse("2026-10-03T21:40:00Z");
    expect(lentUntil(lent)).toEqual({ who: "ada@example.com", at });
    expect(lentUntil(login({ displayIdentity: "ada@example.com" }))).toBeNull();
    expect(lentUntil(login({ displayIdentity: "x · lent until yesterday" }))).toBeNull();

    const before = agentLoginStatus(lent, at - 3 * 60 * 60_000);
    expect(before.text).toMatch(/^Connected · sign-in lent from a computer · ada@example\.com · expires in 3 h \(/);
    expect(before.warn).toBe(false);
    const soon = agentLoginStatus(lent, at - 20 * 60_000);
    expect(soon.text).toContain("expires in 20 min");
    expect(soon.warn).toBe(true);
    const after = agentLoginStatus(lent, at + 60_000);
    expect(after.text).toMatch(/^Expired .*agents can no longer sign in with it\. Connect a login again\.$/);
    expect(after.text).not.toContain("Connected");
    expect(after.warn).toBe(true);
    // The time is rendered in the viewer's own zone, not the uploader's.
    expect(after.text).toContain(new Date(at).toLocaleString());
  });

  // PRO-82 on the desktop: the account service's own sign-in is the first way offered for Claude.
  describe("Log in with Claude", () => {
    const started = { attemptId: "attempt_1", authorizeUrl: "https://claude.com/cai/oauth/authorize?state=s", expiresInSeconds: 600, opened: true };
    const begin = async () => {
      vi.mocked(api.cloudAgentClaudeLoginStart).mockResolvedValue(started);
      await show();
      fireEvent.click(within(row("claude")).getByRole("button", { name: "Log in with Claude" }));
      consent(within(row("claude")).getByTestId("agent-login-consent"));
      fireEvent.click(within(row("claude")).getByRole("button", { name: "Open Claude to sign in" }));
      return within(await within(row("claude")).findByTestId("agent-login-code"));
    };

    it("is the first and primary way for Claude, with the temporary lend after it; other agents have none", async () => {
      await show();
      const labels = within(row("claude")).getAllByRole("button").map((button) => button.textContent);
      expect(labels).toEqual(["Log in with Claude", "Connect with an API key", "Lend this computer's Claude Code sign-in (temporary)"]);
      // Codex has its own, "Log in with ChatGPT"; Cursor has none.
      expect(within(row("cursor")).queryByRole("button", { name: /Log in with/ })).toBeNull();
    });

    it("starts after both consents, then takes the code in a native dialog and stores a login that is renewed", async () => {
      vi.mocked(api.cloudAgentClaudeLoginComplete).mockImplementation(async () => {
        stored = [login({ displayIdentity: "ada@example.com" })];
        return { status: "complete", credential: stored[0] };
      });
      await show();
      fireEvent.click(within(row("claude")).getByRole("button", { name: "Log in with Claude" }));
      const panel = within(row("claude")).getByTestId("agent-login-consent");
      expect(panel.textContent).toContain("You sign in to Claude in your browser and approve access for Acme Robotics");
      expect(panel.textContent).toContain("receives a login it can renew");
      expect(panel.textContent).toContain("every member's cloud workspaces of Acme Robotics");
      expect(panel.textContent).toContain("Disconnecting does not sign you out at the provider");
      const go = within(panel).getByRole("button", { name: "Open Claude to sign in" });
      expect(go.hasAttribute("disabled")).toBe(true);
      vi.mocked(api.cloudAgentClaudeLoginStart).mockResolvedValue(started);
      consent(panel);
      fireEvent.click(go);
      const code = within(await within(row("claude")).findByTestId("agent-login-code"));
      const agreed = { contextRevision: "org-revision", organizationSharing: true, machineInstallation: true, replaceExisting: false, organizationId: "org-1" };
      expect(api.cloudAgentClaudeLoginStart).toHaveBeenCalledWith(agreed);
      // No field for the code on the page: the app asks for it in its own dialog.
      expect(document.querySelector('input[type="text"], input[type="password"], textarea')).toBeNull();
      // While a sign-in is open, the other ways to change this login wait.
      expect(within(row("claude")).getByRole("button", { name: "Connect with an API key" }).hasAttribute("disabled")).toBe(true);

      fireEvent.click(code.getByRole("button", { name: "Enter the code" }));
      await waitFor(() => expect(screen.getByTestId("agent-logins-notice").textContent).toContain("keeps this login and renews it"));
      expect(api.cloudAgentClaudeLoginComplete).toHaveBeenCalledWith("attempt_1", agreed);
      expect(within(row("claude")).queryByTestId("agent-login-code")).toBeNull();
      expect(within(row("claude")).getByTestId("agent-login-status").textContent).toMatch(/^Connected · subscription login · ada@example\.com/);
    });

    it("keeps the sign-in open after a wrong code or an outage, and ends it when it expired", async () => {
      const code = await begin();
      vi.mocked(api.cloudAgentClaudeLoginComplete).mockResolvedValueOnce({ status: "code-invalid", attemptsLeft: 3 });
      fireEvent.click(code.getByRole("button", { name: "Enter the code" }));
      expect((await screen.findByRole("alert")).textContent).toContain("Claude did not accept that code (3 tries left)");
      expect(within(row("claude")).getByTestId("agent-login-code")).toBeTruthy();

      vi.mocked(api.cloudAgentClaudeLoginComplete).mockResolvedValueOnce({ status: "unavailable" });
      fireEvent.click(code.getByRole("button", { name: "Enter the code" }));
      await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("could not be reached"));
      expect(within(row("claude")).getByTestId("agent-login-code")).toBeTruthy();

      // Canceling the native dialog is not the end of the sign-in either.
      vi.mocked(api.cloudAgentClaudeLoginComplete).mockRejectedValueOnce({ code: "cloud_provider_entry_cancelled" });
      fireEvent.click(code.getByRole("button", { name: "Enter the code" }));
      await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Key entry canceled"));
      expect(within(row("claude")).getByTestId("agent-login-code")).toBeTruthy();

      vi.mocked(api.cloudAgentClaudeLoginComplete).mockResolvedValueOnce({ status: "expired" });
      fireEvent.click(code.getByRole("button", { name: "Enter the code" }));
      await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("expired"));
      expect(within(row("claude")).queryByTestId("agent-login-code")).toBeNull();
      expect(within(row("claude")).getByTestId("agent-login-status").textContent).toBe("Not connected");
    });

    // Review of #293: another admin stores a login during the ten minutes; the panel had no way to choose Replace.
    it("asks for the replace choice in the open sign-in when a login was stored meanwhile", async () => {
      const code = await begin();
      vi.mocked(api.cloudAgentClaudeLoginComplete).mockImplementationOnce(async () => {
        stored = [login({ authKind: "api-key" })];
        throw { code: "cloud_agent_login_replace_unconfirmed" };
      });
      fireEvent.click(code.getByRole("button", { name: "Enter the code" }));
      expect((await screen.findByRole("alert")).textContent).toContain("A login was stored for this agent after you started");
      // The sign-in is still open, with the choice in it, and cannot be finished without making it.
      const choice = await code.findByTestId("agent-login-replace");
      expect(choice.textContent).toContain("Replace the API key now stored for Claude Code.");
      expect(code.getByRole("button", { name: "Enter the code" }).hasAttribute("disabled")).toBe(true);
      vi.mocked(api.cloudAgentClaudeLoginComplete).mockResolvedValueOnce({ status: "complete" });
      fireEvent.click(within(choice).getByRole("checkbox"));
      fireEvent.click(code.getByRole("button", { name: "Enter the code" }));
      await waitFor(() => expect(api.cloudAgentClaudeLoginComplete).toHaveBeenLastCalledWith("attempt_1", expect.objectContaining({ replaceExisting: true })));
      await waitFor(() => expect(within(row("claude")).queryByTestId("agent-login-code")).toBeNull());
    });

    it("opens the page again and cancels the sign-in", async () => {
      const code = await begin();
      vi.mocked(api.cloudAgentClaudeLoginOpen).mockResolvedValue(undefined);
      fireEvent.click(code.getByRole("button", { name: "Open the page again" }));
      expect(api.cloudAgentClaudeLoginOpen).toHaveBeenCalledWith(started.authorizeUrl);
      vi.mocked(api.cloudAgentClaudeLoginCancel).mockRejectedValue({ code: "cloud_workspace_unavailable" });
      fireEvent.click(code.getByRole("button", { name: "Cancel sign-in" }));
      await waitFor(() => expect(within(row("claude")).queryByTestId("agent-login-code")).toBeNull());
      expect(api.cloudAgentClaudeLoginCancel).toHaveBeenCalledWith("attempt_1", "org-revision", "org-1");
      // Nothing was stored, and the other ways are offered again.
      expect(api.cloudAgentClaudeLoginComplete).not.toHaveBeenCalled();
      expect(within(row("claude")).getByRole("button", { name: "Connect with an API key" }).hasAttribute("disabled")).toBe(false);
    });

    it("says so when the server does not offer the sign-in, and that it replaces a stored login", async () => {
      stored = [login({ authKind: "api-key" })];
      vi.mocked(api.cloudAgentClaudeLoginStart).mockRejectedValue({ code: "cloud_agent_login_flow_unavailable" });
      await show();
      fireEvent.click(within(row("claude")).getByRole("button", { name: "Replace by logging in with Claude" }));
      const panel = within(row("claude")).getByTestId("agent-login-consent");
      expect(within(panel).getByTestId("agent-login-replace").textContent).toContain("Replace the API key now stored for Claude Code.");
      const go = within(panel).getByRole("button", { name: "Open Claude to sign in" });
      const boxes = within(panel).getAllByRole("checkbox");
      fireEvent.click(boxes[1]!);
      fireEvent.click(boxes[2]!);
      expect(go.hasAttribute("disabled")).toBe(true);
      fireEvent.click(boxes[0]!);
      fireEvent.click(go);
      expect((await screen.findByRole("alert")).textContent).toContain("does not offer Log in with Claude yet");
      expect(api.cloudAgentClaudeLoginStart).toHaveBeenCalledWith(expect.objectContaining({ replaceExisting: true }));
      expect(within(row("claude")).queryByTestId("agent-login-code")).toBeNull();
    });

    it("words every way a sign-in can end", () => {
      expect(signInOutcome({ status: "complete" })).toMatchObject({ done: true, over: true });
      expect(signInOutcome({ status: "code-invalid", attemptsLeft: 1 }).text).toContain("(1 try left)");
      expect(signInOutcome({ status: "code-invalid" })).toMatchObject({ done: false, over: false });
      expect(signInOutcome({ status: "pending" })).toMatchObject({ done: false, over: false });
      for (const status of ["expired", "canceled", "failed", "something-new"]) {
        const result = signInOutcome({ status });
        expect(result).toMatchObject({ done: false, over: true });
        expect(result.text).not.toContain("something-new");
      }
    });
  });

  // The owner's design: Codex's own device-code login, run on this Mac in a throwaway home, its code shown in one dialog.
  describe("Log in with ChatGPT (Codex)", () => {
    const started = { attemptId: "codex-login-1", userCode: "WXYZ-12345", verificationUrl: "https://auth.openai.com/codex/device", expiresInSeconds: 900 };
    const writeText = vi.fn();
    beforeEach(() => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      writeText.mockReset().mockResolvedValue(undefined);
      Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
      vi.mocked(api.cloudAgentCodexLoginStart).mockResolvedValue(started);
      vi.mocked(api.cloudAgentCodexLoginStatus).mockResolvedValue({ status: "waiting" });
      vi.mocked(api.cloudAgentCodexLoginOpen).mockResolvedValue(undefined);
      vi.mocked(api.cloudAgentCodexLoginCancel).mockResolvedValue(undefined);
    });
    afterEach(() => vi.useRealTimers());
    const begin = async () => {
      await show();
      fireEvent.click(within(row("codex")).getByRole("button", { name: "Log in with ChatGPT" }));
      const panel = within(row("codex")).getByTestId("agent-login-consent");
      const go = within(panel).getByRole("button", { name: "Get a code to sign in with ChatGPT" });
      expect(go.hasAttribute("disabled")).toBe(true);
      consent(panel.parentElement!.querySelector('[data-testid="agent-login-consent"]') as HTMLElement);
      fireEvent.click(go);
      return within(await screen.findByTestId("codex-sign-in"));
    };
    const check = () => act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    const status = () => screen.getByTestId("codex-sign-in-status").textContent;

    it("is the first way for Codex, with the lend of this Mac's sign-in as the second choice", async () => {
      await show();
      const labels = within(row("codex")).getAllByRole("button").map((button) => button.textContent);
      expect(labels).toEqual(["Log in with ChatGPT", "Connect with an API key", "Lend this computer's Codex sign-in (temporary)"]);
      fireEvent.click(within(row("codex")).getByRole("button", { name: "Log in with ChatGPT" }));
      const panel = within(row("codex")).getByTestId("agent-login-consent");
      expect(panel.textContent).toContain("runs on this computer in a separate, temporary home, so the Codex login you use here is not touched");
      expect(panel.textContent).toContain("approve access for Acme Robotics");
      expect(panel.textContent).toContain("It is your own subscription");
      expect(panel.textContent).toContain("the login stays until an owner or admin disconnects it");
      expect(panel.textContent).toContain("Disconnecting does not sign you out at the provider");
    });

    it("shows the code large and copyable, opens OpenAI's page with it copied, and stores the login once Codex has it", async () => {
      const dialog = await begin();
      expect(api.cloudAgentCodexLoginStart).toHaveBeenCalledWith({ contextRevision: "org-revision", organizationSharing: true, machineInstallation: true, replaceExisting: false, organizationId: "org-1" });
      expect(dialog.getByTestId("codex-sign-in-code").textContent).toBe("WXYZ-12345");
      expect(status()).toBe("Waiting for you to sign in to ChatGPT and enter the code…");
      fireEvent.click(dialog.getByRole("button", { name: "Open the ChatGPT page and copy the code" }));
      await waitFor(() => expect(writeText).toHaveBeenCalledWith("WXYZ-12345"));
      expect(api.cloudAgentCodexLoginOpen).toHaveBeenCalledWith("codex-login-1");
      await check();
      expect(api.cloudAgentCodexLoginStatus).toHaveBeenCalledTimes(1);
      expect(status()).toContain("Waiting");
      vi.mocked(api.cloudAgentCodexLoginStatus).mockImplementation(async () => {
        stored = [login({ provider: "codex", displayIdentity: "ada@example.com" })];
        return { status: "complete", credential: stored[0] };
      });
      await check();
      await waitFor(() => expect(status()).toBe("Signed in as ada@example.com. Codex is connected for this organization's cloud workspaces. The account service keeps this login and renews it."));
      await waitFor(() => expect(within(row("codex")).getByTestId("agent-login-status").textContent).toMatch(/^Connected · subscription login · ada@example\.com/));
      // The code went to the clipboard and the dialog only: never to the app's other calls.
      for (const call of [...vi.mocked(api.cloudAgentCodexLoginStatus).mock.calls, ...vi.mocked(api.cloudAgentCodexLoginOpen).mock.calls]) {
        expect(JSON.stringify(call)).not.toContain("WXYZ-12345");
      }
      expect(row("codex").textContent).not.toContain("WXYZ-12345");
      expect(refreshCloudCatalog).toHaveBeenCalledWith("org-1");
      fireEvent.click(dialog.getByRole("button", { name: "Done" }));
      await waitFor(() => expect(screen.queryByTestId("codex-sign-in")).toBeNull());
      expect(screen.getByTestId("agent-logins-notice").textContent).toContain("Codex is connected");
      // No more checks once it is over.
      await check();
      expect(api.cloudAgentCodexLoginStatus).toHaveBeenCalledTimes(2);
    });

    it("shows the page the CLI printed as a link that opens in the browser", async () => {
      vi.mocked(api.cloudAgentCodexLoginStart).mockResolvedValue({ ...started, verificationUrl: "https://auth.openai.com/codex/device?from=cli-output" });
      const dialog = await begin();
      const line = dialog.getByTestId("codex-sign-in-page");
      expect(line.textContent).toBe("Enter the code at https://auth.openai.com/codex/device?from=cli-output");
      const link = within(line).getByRole("link", { name: "https://auth.openai.com/codex/device?from=cli-output" });
      expect(link.getAttribute("href")).toBe("https://auth.openai.com/codex/device?from=cli-output");
      // A click opens it through the app (the default browser), not in this window, and copies nothing.
      const click = new MouseEvent("click", { bubbles: true, cancelable: true });
      link.dispatchEvent(click);
      expect(click.defaultPrevented).toBe(true);
      expect(api.cloudAgentCodexLoginOpen).toHaveBeenCalledWith("codex-login-1");
      expect(writeText).not.toHaveBeenCalled();
    });

    it("says so when the code expired, and gets a new one", async () => {
      const dialog = await begin();
      vi.mocked(api.cloudAgentCodexLoginStatus).mockResolvedValueOnce({ status: "expired" });
      await check();
      await waitFor(() => expect(status()).toBe("This code expired before the sign-in was finished. Nothing was stored. Get a new code to try again."));
      expect(dialog.queryByTestId("codex-sign-in-code")).toBeNull();
      vi.mocked(api.cloudAgentCodexLoginStart).mockResolvedValueOnce({ ...started, attemptId: "codex-login-2", userCode: "NEWC-67890" });
      fireEvent.click(dialog.getByRole("button", { name: "Get a new code" }));
      await waitFor(() => expect(dialog.getByTestId("codex-sign-in-code").textContent).toBe("NEWC-67890"));
      expect(api.cloudAgentCodexLoginStart).toHaveBeenCalledTimes(2);
      await check();
      expect(api.cloudAgentCodexLoginStatus).toHaveBeenLastCalledWith("codex-login-2", expect.objectContaining({ organizationSharing: true }));
    });

    it("cancels: Codex is stopped on this Mac and nothing is stored", async () => {
      const dialog = await begin();
      vi.mocked(api.cloudAgentCodexLoginCancel).mockResolvedValue(undefined);
      fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(status()).toBe("Sign-in cancelled. Nothing was stored."));
      expect(api.cloudAgentCodexLoginCancel).toHaveBeenCalledWith("codex-login-1");
      const checks = vi.mocked(api.cloudAgentCodexLoginStatus).mock.calls.length;
      await check();
      expect(api.cloudAgentCodexLoginStatus).toHaveBeenCalledTimes(checks);
      fireEvent.click(dialog.getByRole("button", { name: "Close" }));
      await waitFor(() => expect(screen.queryByTestId("codex-sign-in")).toBeNull());
      expect(within(row("codex")).getByTestId("agent-login-status").textContent).toBe("Not connected");
    });

    // Security review of #483: closing Settings with a code shown left Codex running.
    it("cancels the sign-in when Settings closes with a code shown, and not once it is over", async () => {
      await begin();
      vi.mocked(api.cloudAgentCodexLoginCancel).mockResolvedValue(undefined);
      cleanup();
      expect(api.cloudAgentCodexLoginCancel).toHaveBeenCalledWith("codex-login-1");
      vi.mocked(api.cloudAgentCodexLoginCancel).mockClear();
      await begin();
      vi.mocked(api.cloudAgentCodexLoginStatus).mockResolvedValueOnce({ status: "expired" });
      await check();
      await waitFor(() => expect(status()).toContain("expired"));
      cleanup();
      expect(api.cloudAgentCodexLoginCancel).not.toHaveBeenCalled();
    });

    it("says so when the service did not confirm storing the login, and does not send it again", async () => {
      await begin();
      vi.mocked(api.cloudAgentCodexLoginStatus).mockResolvedValueOnce({ status: "unconfirmed", errorCode: "cloud_workspace_unavailable" });
      await check();
      await waitFor(() => expect(status()).toBe("The account service did not confirm storing this login. Refresh to see whether Codex is connected; if it is not, get a new code."));
      expect(screen.getByTestId("codex-sign-in").textContent).toContain("Refresh to see what is stored");
      const calls = vi.mocked(api.cloudAgentCodexLoginStatus).mock.calls.length;
      await check();
      expect(api.cloudAgentCodexLoginStatus).toHaveBeenCalledTimes(calls);
      expect(screen.getByRole("button", { name: "Get a new code" })).toBeTruthy();
    });

    it("asks for the replace choice when a login was stored meanwhile, and waits for it", async () => {
      const dialog = await begin();
      vi.mocked(api.cloudAgentCodexLoginStatus).mockRejectedValueOnce({ code: "cloud_agent_login_replace_unconfirmed" });
      await check();
      const choice = await dialog.findByTestId("agent-login-replace");
      expect(choice.textContent).toContain("Replace the login now stored for Codex.");
      expect(status()).toBe("Waiting for your choice below before the login is stored.");
      const calls = vi.mocked(api.cloudAgentCodexLoginStatus).mock.calls.length;
      await check();
      expect(api.cloudAgentCodexLoginStatus).toHaveBeenCalledTimes(calls);
      fireEvent.click(within(choice).getByRole("checkbox"));
      await check();
      expect(api.cloudAgentCodexLoginStatus).toHaveBeenLastCalledWith("codex-login-1", expect.objectContaining({ replaceExisting: true }));
    });

    it("says why a sign-in could not start, and lends this Mac's Codex sign-in as the second choice", async () => {
      vi.mocked(api.cloudAgentCodexLoginStart).mockRejectedValueOnce({ code: "cloud_agent_codex_cli_missing" });
      await show();
      fireEvent.click(within(row("codex")).getByRole("button", { name: "Log in with ChatGPT" }));
      consent(within(row("codex")).getByTestId("agent-login-consent"));
      fireEvent.click(within(row("codex")).getByRole("button", { name: "Get a code to sign in with ChatGPT" }));
      expect((await screen.findByRole("alert")).textContent).toBe("Codex is not installed on this computer, so its sign-in cannot run here. Install Codex, or connect with an API key.");
      expect(screen.queryByTestId("codex-sign-in")).toBeNull();

      vi.mocked(api.cloudAgentLoginConnect).mockRejectedValueOnce({ code: "cloud_agent_local_login_expired" });
      fireEvent.click(within(row("codex")).getByRole("button", { name: "Lend this computer's Codex sign-in (temporary)" }));
      const panel = within(row("codex")).getByTestId("agent-login-consent");
      expect(panel.textContent).toContain("TerminalX will read the Codex sign-in on this computer and lend its short-lived access token to Acme Robotics");
      consent(panel);
      fireEvent.click(within(row("codex")).getByRole("button", { name: "Read this computer's sign-in and confirm" }));
      expect((await screen.findByRole("alert")).textContent).toBe("The Codex sign-in on this computer has expired or is about to. Run codex once so it renews, then try again.");
      expect(api.cloudAgentLoginConnect).toHaveBeenCalledWith("codex", "local-login", expect.objectContaining({ organizationSharing: true, machineInstallation: true }));
    });

    it("words every state of the sign-in", () => {
      const consent_ = { contextRevision: "r", organizationSharing: true, machineInstallation: true, replaceExisting: false };
      expect(codexSignInLine({ state: "failed", consent: consent_ }).text).toBe("Codex could not finish the sign-in. Nothing was stored. Get a new code to try again.");
      expect(codexSignInLine({ state: "complete", consent: consent_, credential: login({ provider: "codex", sharedUse: "managers" }) }).text).toContain(
        "only workspaces that nobody but owners and admins can drive",
      );
      expect(agentLoginMessage({ code: "cloud_agent_codex_login_unavailable" }, "codex")).toContain("it needs to reach OpenAI");
      expect(agentLoginMessage({ code: "cloud_agent_codex_cli_untrusted" }, "codex")).toContain("or the node it runs on");
    });
  });
});

// PRO-107: agent logins are each organization's own, set for any one the person administers.
describe("an organization's own agent logins", () => {
  it("names the organization it changes, and reads and replaces its login by id", async () => {
    stored = [login({ provider: "codex", authKind: "api-key" })];
    vi.mocked(api.cloudAgentLoginConnect).mockResolvedValue(login({ provider: "codex", authKind: "api-key", version: 2 }));
    render(<OrganizationAgentLogins contextRevision="org-revision" organizationId="org-b" organizationName="Beta" />);
    await screen.findAllByTestId("agent-login");
    expect(screen.getByTestId("agent-logins-title").textContent).toBe("Agent logins for Beta");
    expect(api.cloudAgentLogins).toHaveBeenCalledWith("org-b");
    fireEvent.click(within(row("codex")).getByRole("button", { name: "Replace with an API key" }));
    const panel = within(row("codex")).getByTestId("agent-login-consent");
    expect(panel.textContent).toContain("A secure dialog will ask for the Codex API key for Beta");
    // One login per agent and organization: replacing it is a choice of its own.
    expect(within(panel).getByTestId("agent-login-replace").textContent).toContain("Replace the API key now stored for Codex.");
    consent(panel);
    fireEvent.click(within(panel).getByRole("button", { name: "Enter the key" }));
    await waitFor(() => expect(screen.getByTestId("agent-logins-notice").textContent).toContain("Codex is connected"));
    expect(api.cloudAgentLoginConnect).toHaveBeenCalledWith("codex", "api-key", { contextRevision: "org-revision", organizationSharing: true, machineInstallation: true, replaceExisting: true, organizationId: "org-b" });
  });

  it("says so when the server changes logins only in the active organization", async () => {
    vi.mocked(api.cloudAgentLogins).mockRejectedValue({ code: "active_organization_required" });
    render(<OrganizationAgentLogins contextRevision="org-revision" organizationId="org-b" organizationName="Beta" />);
    expect((await screen.findByRole("alert")).textContent).toBe(
      "This server changes an organization's agent logins only while it is the active organization. Make it the active organization, then try again. Nothing was changed.",
    );
    expect(agentLoginMessage({ code: "cloud_organization_unavailable" })).toContain("you may no longer be a member");
  });

  it("tells its page what is stored each time it reads the list, and null when it could not", async () => {
    const reported = vi.fn();
    stored = [login({})];
    render(<OrganizationAgentLogins contextRevision="org-revision" organizationId="org-b" onLogins={reported} />);
    await waitFor(() => expect(reported).toHaveBeenCalledWith([expect.objectContaining({ provider: "claude" })]));
    cleanup();
    vi.mocked(api.cloudAgentLogins).mockRejectedValue({ code: "organization_admin_required" });
    vi.mocked(api.cloudWorkspacePreflight).mockResolvedValue({ ready: true, checks: [] });
    render(<OrganizationAgentLogins contextRevision="org-revision" organizationId="org-b" onLogins={reported} />);
    await screen.findByTestId("agent-logins-member");
    expect(reported).toHaveBeenLastCalledWith(null);
  });

  it("comes into view only for a request about its own organization", async () => {
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    openAgentLogins("org-a");
    render(<OrganizationAgentLogins contextRevision="org-revision" organizationId="org-b" />);
    await screen.findAllByTestId("agent-login");
    expect(scrolled).not.toHaveBeenCalled();
    cleanup();
    // Not where another section of the page shows them (the setup step).
    openAgentLogins("org-b");
    render(<OrganizationAgentLogins contextRevision="org-revision" organizationId="org-b" reveal={false} />);
    await screen.findAllByTestId("agent-login");
    expect(scrolled).not.toHaveBeenCalled();
    cleanup();
    render(<OrganizationAgentLogins contextRevision="org-revision" organizationId="org-b" />);
    await screen.findAllByTestId("agent-login");
    expect(scrolled).toHaveBeenCalled();
  });

  it("offers an Open web console button when no native secure dialog exists", async () => {
    platformState.secureDialog = false;
    try {
      await show();
      fireEvent.click(within(row("claude")).getByRole("button", { name: "Log in with Claude" }));
      const panel = within(row("claude")).getByTestId("agent-login-consent");
      expect(within(panel).getByRole("note").textContent).toContain("macOS and Windows only");
      expect(within(panel).getByRole("button", { name: "Open web console" })).toBeTruthy();
      consent(panel);
      expect((within(panel).getByRole("button", { name: "Open Claude to sign in" }) as HTMLButtonElement).disabled).toBe(true);
    } finally {
      platformState.secureDialog = true;
    }
  });
});
