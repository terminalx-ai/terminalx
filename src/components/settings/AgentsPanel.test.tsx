import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { agentDetails, openAgent } from "@/test/settingsFold";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HarnessInfo, SessionEntry } from "@/types/session";
import type { AgentReadiness } from "@/lib/agentReadiness";
import type { AgentLoginStatus, AgentLoginTab, ShellKeyOffer } from "@/lib/agentLogins";

const { invoke, listen, refreshHarnesses, startTabAgent, openUrl, store } = vi.hoisted(() => ({
  invoke: vi.fn(), listen: vi.fn(), refreshHarnesses: vi.fn(async () => {}), startTabAgent: vi.fn(async () => true), openUrl: vi.fn(),
  store: { sessions: [] as SessionEntry[] },
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke, Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl }));
vi.mock("@/icons", () => new Proxy({}, { has: () => true, get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : (props: Record<string, unknown>) => <svg {...props} />) }));
vi.mock("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: React.ReactNode }) => children,
  WithTooltip: ({ children }: { children: React.ReactNode }) => children,
  Tooltip: ({ children }: { children: React.ReactNode }) => children,
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => children,
  TooltipContent: () => null,
  Kbd: ({ children }: { children: React.ReactNode }) => <kbd data-slot="kbd">{children}</kbd>,
  KbdGroup: ({ keys }: { keys: string[] }) => <span data-slot="kbd">{keys.map((k, i) => <kbd key={i}>{k}</kbd>)}</span>,
}));
vi.mock("@/lib/sessions", () => ({ refreshHarnesses, getSessionStore: () => store }));
vi.mock("@/lib/tabViews", () => ({ startTabAgent }));
vi.mock("@/components/terminal/TerminalView", () => ({ TerminalView: ({ id }: { id: string }) => <div data-testid="terminal-view" data-pane={id} /> }));
import { checkAgentUpdates } from "@/lib/agentUpdates";
import { AgentsPanel } from "./AgentsPanel";
import { AgentLoginToasts } from "./AgentLoginToasts";
import { useAgentAccountsView } from "./AgentAccounts";
import { resetAgentSetupFlows } from "@/lib/agentSetupFlow";
import { forgetAgentLoginNotices } from "@/lib/agentLogins";
import { resetExperimentalSettingsForTests } from "@/lib/experimentalSettings";
import type { CustomAgent, CustomAgentListed } from "@/lib/api";

const caps = { images: true, steer: false, permissionModes: true, effort: true, slashCommands: true, atMentions: true, fork: true, resume: true };
const claude: HarnessInfo = { id: "claude", name: "Claude Code", binary: "claude", available: true, installable: true, path: "/Users/ada/.local/bin/claude",
  installHint: "curl -fsSL https://claude.ai/install.sh | bash", installUrl: "https://docs.claude.com/claude-code", caps };
const codex: HarnessInfo = { id: "codex", name: "Codex", binary: "codex", available: true, installable: true, path: "/opt/homebrew/bin/codex",
  installHint: "curl -fsSL https://chatgpt.com/codex/install.sh | sh && codex login", installUrl: "https://developers.openai.com/codex/cli", caps };
const opencode: HarnessInfo = { id: "opencode", name: "OpenCode", binary: "opencode", available: false, installHint: "npm i -g opencode-ai", installUrl: "https://opencode.ai", caps };

const KEY = "sk-ant-api03-Zq9vLwPq3bXbmTkF0aB7cD2eF4gH6iJ8kL0mN2oP4qR6sT8uV0wX2yZ4-4f2a";
const MASKED = `sk-ant-api03-${"•".repeat(24)}4f2a`;

const ready = (id: string, more: Partial<AgentReadiness> = {}): AgentReadiness => ({
  state: "ready", checkedAt: "2026-11-11T10:00:00Z", version: id === "claude" ? "2.3.41" : "0.166.0",
  loginMethod: id === "claude" ? "Claude account" : "ChatGPT account", plan: id === "claude" ? "max" : "pro",
  account: "ada@example.com", organization: id === "claude" ? "Acme" : null, ...more,
});
const signedOut = (id: string): AgentReadiness => ({ state: "signed_out", checkedAt: "2026-11-11T10:00:00Z", version: id === "claude" ? "2.3.41" : "0.166.0" });

/** The backend, as the commands see it. */
let readiness: Record<string, AgentReadiness>;
let logins: Record<string, AgentLoginStatus>;
let offers: Record<string, ShellKeyOffer | null>;
let running: Record<string, AgentLoginTab[]>;
let verification: { ok: boolean; reason?: string };
let saved: { harness: string; key: string }[];
let latest: Record<string, string | null>;
let experimentalSwitches: { customAgents?: boolean };
let customAgentList: CustomAgentListed[];
let approval: CustomAgent | null;

function backend(command: string, args: Record<string, unknown> = {}) {
  const harness = args.harness as string;
  const now = new Date().toISOString();
  switch (command) {
    case "check_agent_readiness": return readiness[harness] ?? { state: "missing", checkedAt: now, version: null };
    case "agent_updates_check": return Object.entries(latest).flatMap(([id, version]) => version ? [{ harness: id, name: id, installed: readiness[id].version, latest: version, behind: version !== readiness[id].version, offer: null }] : []);
    case "agent_login_status": return logins[harness];
    case "agent_login_shell_offer": return offers[harness] ?? null;
    case "agent_login_save_key":
      saved.push({ harness, key: args.key as string });
      logins[harness] = { ...logins[harness], mode: "api_key", saved: { masked: harness === "claude" ? MASKED : `sk-proj-${"•".repeat(24)}9Qx1`, savedAt: now }, verified: undefined };
      running[harness] = running[harness].map((tab) => ({ ...tab, current: false }));
      return logins[harness];
    case "agent_login_verify": {
      const verified = { ...verification, checkedAt: now };
      logins[harness] = { ...logins[harness], verified };
      return verified;
    }
    case "agent_login_remove_key":
      logins[harness] = { ...logins[harness], mode: "subscription", saved: undefined, verified: undefined };
      running[harness] = running[harness].map((tab) => ({ ...tab, current: false }));
      return logins[harness];
    case "agent_login_set_mode":
      logins[harness] = { ...logins[harness], mode: args.mode as AgentLoginStatus["mode"] };
      return logins[harness];
    case "agent_login_import_shell":
      logins[harness] = { ...logins[harness], mode: "api_key", saved: { masked: `sk-proj-${"•".repeat(24)}9Qx1`, savedAt: now, fromShell: { file: offers[harness]?.file } } };
      offers[harness] = null;
      running[harness] = running[harness].map((tab) => ({ ...tab, current: false }));
      return logins[harness];
    case "agent_login_dismiss_shell":
      offers[harness] = null;
      return null;
    case "agent_login_set_base_url":
      logins[harness] = { ...logins[harness], baseUrl: (args.baseUrl as string | null)?.replace(/\/$/, "") ?? undefined };
      return logins[harness];
    case "agent_login_tabs": return running[harness];
    // #980, as the core answers before any account is added: This Mac's login, and the saved key while there is one.
    case "agent_accounts_list": {
      const login = logins[harness];
      const usingKey = login.mode === "api_key" && !!login.saved;
      const local = { id: "local", agent: harness, kind: "subscription", label: "This Mac's login", email: null, plan: null, organization: null, local: true, isDefault: !usingKey, missing: false, addedAt: null };
      const key = login.saved ? [{ id: "api-key", agent: harness, kind: "apiKey", label: "API key", email: null, plan: null, organization: null, local: false, isDefault: usingKey, missing: false, addedAt: login.saved.savedAt }] : [];
      return { agent: harness, accounts: [local, ...key], defaultAccount: usingKey ? "api-key" : "local", projectDefaults: {} };
    }
    case "stop_tab": return null;
    // PRO-157: each tab's Executable and settings file rows.
    case "agent_executable": {
      const path = harness === "claude" ? claude.path! : harness === "codex" ? codex.path! : null;
      return { harness, chosen: null, path, system: path, version: readiness[harness]?.version ?? null, problem: null };
    }
    case "agent_config_file":
      return harness === "codex"
        ? { path: "/Users/ada/.codex/config.toml", displayPath: "~/.codex/config.toml", exists: true }
        : { path: "/Users/ada/.claude/settings.json", displayPath: "~/.claude/settings.json", exists: true };
    case "experimental_settings": return experimentalSwitches;
    case "custom_agents": return customAgentList;
    case "custom_agent_save": return approval;
    case "custom_agent_remove":
      customAgentList = customAgentList.filter((agent) => agent.id !== args.id);
      return null;
    default: throw new Error(`unexpected command ${command}`);
  }
}

const calls = (command: string) => invoke.mock.calls.filter(([name]) => name === command).map(([, args]) => args);

/** The page with its first agent opened, which is where most of these tests look. */
function show(harnesses: HarnessInfo[] = [claude, codex], { closed = false } = {}) {
  // Settings → Agents looks for releases in the section above this one.
  void checkAgentUpdates();
  const view = render(<>
    <AgentsPanel harnesses={harnesses} checkRun={0} busy={false} onRecheck={() => {}} />
    <AgentLoginToasts />
  </>);
  if (!closed) openAgent(harnesses[0].id);
  return view;
}

const statusLine = () => within(agentDetails()).getAllByRole("status").find((node) => node.closest("section, [role=region]") === agentDetails())!;
const row = (label: string) => within(agentDetails()).getByText(label, { selector: "dt" }).nextElementSibling!.textContent;
const toast = (title: string) => screen.getByRole("status", { name: title });

beforeEach(() => {
  vi.clearAllMocks();
  resetAgentSetupFlows();
  forgetAgentLoginNotices();
  readiness = { claude: ready("claude"), codex: ready("codex") };
  logins = {
    claude: { harness: "claude", variable: "ANTHROPIC_API_KEY", mode: "default" },
    codex: { harness: "codex", variable: "OPENAI_API_KEY", mode: "default", config: "~/.codex/config.toml" },
  };
  offers = {};
  running = {
    claude: [{ sessionId: "s1", tabId: "t1", current: true }, { sessionId: "s2", tabId: "t2", current: true }],
    codex: [{ sessionId: "s3", tabId: "t3", current: true }],
  };
  verification = { ok: true };
  saved = [];
  latest = { claude: "2.3.41", codex: "0.167.0" };
  experimentalSwitches = {};
  customAgentList = [];
  approval = null;
  resetExperimentalSettingsForTests();
  store.sessions = [
    { id: "s1", tabs: [{ id: "t1", harness: "claude" }] },
    { id: "s2", tabs: [{ id: "t2", harness: "claude" }] },
    { id: "s3", tabs: [{ id: "t3", harness: "codex" }] },
  ] as unknown as SessionEntry[];
  invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => backend(command, args));
  listen.mockResolvedValue(() => {});
});
afterEach(() => { cleanup(); invoke.mockReset(); vi.useRealTimers(); });

describe("Agents · API key (PRO-306)", () => {
  it("shows which login each agent uses", async () => {
    show();
    await waitFor(() => expect(statusLine().textContent).toBe("Signed in"));
    expect(screen.getByRole("button", { name: "Claude Code: Signed in", expanded: true })).toBeTruthy();
    expect(screen.getByRole("radio", { name: /Claude subscription/, checked: true })).toBeTruthy();
    expect(screen.getByRole("radio", { name: /API key\s*ANTHROPIC_API_KEY/, checked: false })).toBeTruthy();
    // PRO-377: the installed version beside the latest release.
    await waitFor(() => expect(row("Version")).toBe("2.3.41 · up to date"));
    expect(row("Login")).toBe("Claude Max · ada@example.com");
    expect(row("Organization")).toBe("Acme");
    await waitFor(() => expect((within(agentDetails()).getByRole("textbox", { name: "Claude Code executable" }) as HTMLInputElement).placeholder).toBe("~/.local/bin/claude"));

    openAgent("codex");
    expect(await screen.findByRole("radio", { name: /ChatGPT\s*ada@example.com · Pro/, checked: true })).toBeTruthy();
    await waitFor(() => expect(row("Config")).toBe("~/.codex/config.toml"));
    await waitFor(() => expect((within(agentDetails()).getByRole("textbox", { name: "Codex executable" }) as HTMLInputElement).placeholder).toBe("/opt/homebrew/bin/codex"));
    await waitFor(() => expect(row("Version")).toBe("0.166.0 · 0.167.0 available"));
  });

  it("shows the version alone when the latest release is not known", async () => {
    latest = { claude: null, codex: null };
    show();
    await waitFor(() => expect(row("Version")).toBe("2.3.41"));
  });

  it("says nothing about releases for a version other than the one that was compared", async () => {
    show();
    await waitFor(() => expect(row("Version")).toBe("2.3.41 · up to date"));
    readiness.claude = ready("claude", { version: "2.3.42" });
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(row("Version")).toBe("2.3.42"));
  });

  it("saves a key to the Keychain, shows it masked, and restarts exactly the agent's running tabs", async () => {
    show();
    fireEvent.click(await screen.findByRole("radio", { name: /API key/ }));
    expect(screen.getByText("Kept in the keyring. TerminalX passes it to Claude Code when a tab starts, in place of ANTHROPIC_API_KEY.")).toBeTruthy();
    const field = screen.getByLabelText("Anthropic API key") as HTMLInputElement;
    expect(field.type).toBe("password");
    fireEvent.change(field, { target: { value: KEY } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(toast("API key saved to the keyring")).toBeTruthy());
    expect(saved).toEqual([{ harness: "claude", key: KEY }]);
    expect(toast("API key saved to the keyring").textContent).toContain("New Claude Code tabs use it. 2 running tabs keep their current login until you restart them.");
    expect(screen.getByLabelText("Saved Anthropic API key").textContent).toBe(MASKED);
    expect(screen.getByText("Saved")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove" })).toBeTruthy();
    // The key itself is nowhere on the page once saved.
    expect(document.body.textContent).not.toContain(KEY.slice(13, -4));
    expect(screen.queryByLabelText("Anthropic API key")).toBeNull();

    await waitFor(() => expect(statusLine().textContent).toBe("Using an API key · verified just now"));
    expect(calls("agent_login_verify")).toEqual([{ harness: "claude" }]);
    expect(row("Login")).toBe("API key · ANTHROPIC_API_KEY · Keyring");
    // PRO-377: the organization stays in the details with a key in use.
    expect(row("Organization")).toBe("Acme");
    // The badge follows the readiness check a save asks for, which may answer after the key's own check.
    expect(await screen.findByRole("button", { name: "Claude Code: Using an API key" })).toBeTruthy();

    // A Codex tab, a tab already on the new key: neither is restarted.
    running.claude.push({ sessionId: "s1", tabId: "t9", current: true });
    fireEvent.click(within(toast("API key saved to the keyring")).getByRole("button", { name: "Restart 2 tabs" }));
    await waitFor(() => expect(screen.queryByRole("status", { name: "API key saved to the keyring" })).toBeNull());
    expect(calls("stop_tab")).toEqual([{ sessionId: "s1", tabId: "t1" }, { sessionId: "s2", tabId: "t2" }]);
    expect(startTabAgent.mock.calls.map((call) => (call as unknown as [SessionEntry, { id: string }])[1].id)).toEqual(["t1", "t2"]);
  });

  it("says nothing about restarts when no tab of the agent is running", async () => {
    running.claude = [];
    show();
    fireEvent.click(await screen.findByRole("radio", { name: /API key/ }));
    fireEvent.change(screen.getByLabelText("Anthropic API key"), { target: { value: KEY } });
    fireEvent.keyDown(screen.getByLabelText("Anthropic API key"), { key: "Enter" });
    await waitFor(() => expect(toast("API key saved to the keyring").textContent).toContain("New Claude Code tabs use it."));
    expect(toast("API key saved to the keyring").textContent).not.toContain("running");
    expect(within(toast("API key saved to the keyring")).queryByRole("button", { name: /Restart/ })).toBeNull();
  });

  it.each([0, 1, 2])("removes the key with %i running tabs and goes back to the subscription login", async (count) => {
    running.claude = running.claude.slice(0, count);
    if (count) {
      // A tab already on the new login must not inflate the retained-login count.
      invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => command === "agent_login_tabs"
        ? [...running[args!.harness as string], { sessionId: "s4", tabId: "t4", current: true }]
        : backend(command, args));
    }
    logins.claude = { ...logins.claude, mode: "api_key", saved: { masked: MASKED, savedAt: "2026-11-11T09:00:00Z" }, verified: { ok: true, checkedAt: new Date().toISOString() } };
    show();
    await waitFor(() => expect(statusLine().textContent).toBe("Using an API key · verified just now"));
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Remove" }));
    const title = "API key removed · Claude Code uses your Claude login again";
    await waitFor(() => expect(toast(title)).toBeTruthy());
    expect(calls("agent_login_remove_key")).toEqual([{ harness: "claude" }]);
    expect(toast(title).textContent).toContain("Deleted from the keyring. New tabs sign in with Claude Max (ada@example.com).");
    if (count) {
      expect(toast(title).textContent).toContain(count === 1
        ? "1 running tab keeps its current login until you restart it."
        : "2 running tabs keep their current login until you restart them.");
      expect(toast(title).textContent).toContain("Usage in these tabs may still be billed to their current login.");
    } else {
      expect(toast(title).textContent).not.toContain("running");
      expect(toast(title).textContent).not.toContain("billed");
    }
    expect(toast(title).textContent).toContain("This does not revoke the key with your provider.");
    expect(within(toast(title)).queryByRole("button", { name: /Restart/ })).toBeNull();
    expect(calls("stop_tab")).toEqual([]);
    expect(startTabAgent).not.toHaveBeenCalled();
    expect(statusLine().textContent).toBe("Signed in");
    expect(screen.getByRole("radio", { name: /Claude subscription/, checked: true })).toBeTruthy();
    expect(row("Login")).toBe("Claude Max · ada@example.com");
    expect(screen.queryByLabelText("Saved Anthropic API key")).toBeNull();
  });

  it("goes back to sign-in required when there is no subscription login to return to", async () => {
    readiness.claude = signedOut("claude");
    logins.claude = { ...logins.claude, mode: "api_key", saved: { masked: MASKED, savedAt: "2026-11-11T09:00:00Z" } };
    running.claude = [];
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Remove" }));
    const title = "API key removed · Claude Code needs a sign-in";
    await waitFor(() => expect(toast(title)).toBeTruthy());
    expect(toast(title).textContent).toContain("Deleted from the keyring. Sign in to Claude Code below to start new tabs.");
    expect(toast(title).textContent).not.toContain("running");
    expect(within(toast(title)).queryByRole("button", { name: /Restart/ })).toBeNull();
    await waitFor(() => expect(statusLine().textContent).toBe("Sign in required"));
    expect(row("Login")).toBe("None · sign in required");
    expect(screen.getByRole("button", { name: "Sign in to Claude Code" })).toBeTruthy();
  });

  it("reports a key the provider refuses as not verified, with the reason", async () => {
    verification = { ok: false, reason: "api.anthropic.com refused this key (HTTP 401). Check it was copied whole, or make a new one" };
    show();
    fireEvent.click(await screen.findByRole("radio", { name: /API key/ }));
    fireEvent.change(screen.getByLabelText("Anthropic API key"), { target: { value: KEY } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(statusLine().textContent).toBe("Using an API key · not verified: api.anthropic.com refused this key (HTTP 401). Check it was copied whole, or make a new one"));
    // The tab's badge follows once the page has the new status.
    await waitFor(() => expect(screen.getByRole("button", { name: "Claude Code: Using an API key" }).querySelector(".text-add")).toBeNull());
    // Refresh asks the provider again.
    verification = { ok: true };
    fireEvent.click(within(statusLine().parentElement!).getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(statusLine().textContent).toBe("Using an API key · verified just now"));
    expect(calls("agent_login_verify")).toHaveLength(2);
  });

  it("offers the login shell's key once, imports it on request and names the file it came from", async () => {
    offers.codex = { variable: "OPENAI_API_KEY", file: "~/.zshrc" };
    show([codex]);
    const offer = await screen.findByText(/in your login shell/);
    expect(offer.textContent).toBe("Found OPENAI_API_KEY in your login shell (~/.zshrc). Copy it to the keyring so new tabs use it without that file?");
    expect(calls("agent_login_import_shell")).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Import to the keyring" }));

    const title = "Imported OPENAI_API_KEY from your shell environment";
    await waitFor(() => expect(toast(title)).toBeTruthy());
    expect(toast(title).textContent).toContain("Codex uses it in new tabs. Switch back to ChatGPT any time. 1 running tab keeps its current login until you restart it.");
    expect(screen.getByRole("radio", { name: /API key/, checked: true })).toBeTruthy();
    expect(screen.getByText("From your shell")).toBeTruthy();
    expect(screen.getByText(/A copy is now in the keyring/).textContent).toBe("Found in your login shell (~/.zshrc). A copy is now in the keyring, so it works without that file.");
    // PRO-377: no second Keychain note under an imported key.
    expect(screen.queryByText(/^Kept in the keyring/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Import to the keyring" })).toBeNull();
    await waitFor(() => expect(screen.getByLabelText("Verified")).toBeTruthy());
  });

  it("does not ask again once the offer is declined", async () => {
    offers.claude = { variable: "ANTHROPIC_API_KEY" };
    show();
    expect((await screen.findByText(/in your login shell/)).textContent).toBe("Found ANTHROPIC_API_KEY in your login shell. Copy it to the keyring so new tabs use it without that file?");
    fireEvent.click(screen.getByRole("button", { name: "Don't import" }));
    await waitFor(() => expect(screen.queryByText(/in your login shell/)).toBeNull());
    expect(calls("agent_login_dismiss_shell")).toEqual([{ harness: "claude" }]);
    expect(calls("agent_login_import_shell")).toHaveLength(0);
  });

  it("points Codex's key at a custom OpenAI-compatible provider", async () => {
    logins.codex = { ...logins.codex, mode: "api_key", saved: { masked: `sk-proj-${"•".repeat(24)}9Qx1`, savedAt: "2026-11-11T09:00:00Z" } };
    show([codex]);
    const custom = await screen.findByRole("button", { name: /Custom provider\s*Any OpenAI-compatible endpoint, set with OPENAI_BASE_URL/ });
    fireEvent.click(custom);
    fireEvent.change(screen.getByLabelText("Base URL"), { target: { value: "https://llm.example.com/v1/" } });
    fireEvent.click(within(custom.parentElement!).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.getByRole("button", { name: /Custom provider\s*https:\/\/llm.example.com\/v1/ })).toBeTruthy());
    expect(calls("agent_login_set_base_url")).toEqual([{ harness: "codex", baseUrl: "https://llm.example.com/v1/" }]);
    expect(calls("agent_login_verify")).toEqual([{ harness: "codex" }]);
    fireEvent.click(screen.getByRole("button", { name: "Use OpenAI" }));
    await waitFor(() => expect(calls("agent_login_set_base_url")).toHaveLength(2));
    expect(calls("agent_login_set_base_url")[1]).toEqual({ harness: "codex", baseUrl: null });
  });

  it("does not let a custom provider be set for the ChatGPT login, which never uses one", async () => {
    show([codex]);
    fireEvent.click(await screen.findByRole("button", { name: /Custom provider/ }));
    fireEvent.change(screen.getByLabelText("Base URL"), { target: { value: "https://llm.example.com/v1" } });
    expect(screen.getByRole("note").textContent).toBe("A custom provider is used only with an API key: ChatGPT always signs in at OpenAI. Choose API key above to set one.");
    expect(within(screen.getByRole("button", { name: /Custom provider/ }).parentElement!).getByRole("button", { name: "Save" }).hasAttribute("disabled")).toBe(true);
    // One saved earlier, while a key was in use, says it is idle now.
    cleanup();
    logins.codex = { ...logins.codex, mode: "subscription", baseUrl: "https://llm.example.com/v1", saved: { masked: `sk-proj-${"•".repeat(24)}9Qx1`, savedAt: "2026-11-11T09:00:00Z" } };
    show([codex]);
    expect(await screen.findByRole("button", { name: /Custom provider\s*https:\/\/llm.example.com\/v1 · not in use with ChatGPT/ })).toBeTruthy();
    expect(calls("agent_login_set_base_url")).toHaveLength(0);
  });

  it("asks readiness again when the login changes, so New Session and the agent menu hear it", async () => {
    show();
    await waitFor(() => expect(statusLine().textContent).toBe("Signed in"));
    const asked = () => calls("check_agent_readiness").filter((args) => (args as { harness: string }).harness === "claude").length;
    const before = asked();
    fireEvent.click(screen.getByRole("radio", { name: /API key/ }));
    fireEvent.change(screen.getByLabelText("Anthropic API key"), { target: { value: KEY } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(asked()).toBe(before + 1));
    fireEvent.click(screen.getByRole("radio", { name: /Claude subscription/ }));
    await waitFor(() => expect(asked()).toBe(before + 2));
  });

  it("still says what the ChatGPT login is while a saved key stands in for it", async () => {
    logins.codex = { ...logins.codex, mode: "api_key", saved: { masked: `sk-proj-${"•".repeat(24)}9Qx1`, savedAt: "2026-11-11T09:00:00Z" } };
    readiness.codex = { ...ready("codex"), loginMethod: "API key", plan: null, account: null, ownLogin: { state: "ready", loginMethod: "ChatGPT account", plan: "pro", account: "ada@example.com" } };
    show([codex]);
    expect(await screen.findByRole("radio", { name: /ChatGPT\s*ada@example.com · Pro/, checked: false })).toBeTruthy();
    cleanup();
    readiness.codex = { ...ready("codex"), loginMethod: "API key", plan: null, account: null, ownLogin: { state: "signed_out" } };
    show([codex]);
    expect(await screen.findByRole("radio", { name: /ChatGPT\s*Not signed in/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Codex: Using an API key" })).toBeTruthy();
  });

  it("switches between a saved key and the subscription without forgetting the key", async () => {
    logins.claude = { ...logins.claude, mode: "api_key", saved: { masked: MASKED, savedAt: "2026-11-11T09:00:00Z" } };
    show();
    fireEvent.click(await screen.findByRole("radio", { name: /Claude subscription/ }));
    await waitFor(() => expect(statusLine().textContent).toBe("Signed in"));
    expect(calls("agent_login_set_mode")).toEqual([{ harness: "claude", mode: "subscription" }]);
    expect(calls("agent_login_remove_key")).toHaveLength(0);
    fireEvent.click(screen.getByRole("radio", { name: /API key/ }));
    await waitFor(() => expect(screen.getByLabelText("Saved Anthropic API key").textContent).toBe(MASKED));
    expect(calls("agent_login_set_mode")[1]).toEqual({ harness: "claude", mode: "api_key" });
  });

  it("never sends a key that was only typed, and says why a save failed", async () => {
    invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === "agent_login_save_key") throw "Could not save the key to the Keychain. Nothing changed.";
      return backend(command, args);
    });
    show();
    fireEvent.click(await screen.findByRole("radio", { name: /API key/ }));
    expect(screen.getByRole("button", { name: "Save" }).hasAttribute("disabled")).toBe(true);
    fireEvent.change(screen.getByLabelText("Anthropic API key"), { target: { value: KEY } });
    fireEvent.click(screen.getByRole("button", { name: "Show the key" }));
    expect((screen.getByLabelText("Anthropic API key") as HTMLInputElement).type).toBe("text");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Could not save the key to the Keychain. Nothing changed.");
    expect(screen.queryByRole("status", { name: "API key saved to the keyring" })).toBeNull();
    expect(calls("agent_login_tabs")).toHaveLength(0);
  });
});

describe("Agents · accounts (#980)", () => {
  it("with This Mac's login only, shows today's panel and nothing but Add account", async () => {
    show();
    await waitFor(() => expect(statusLine().textContent).toBe("Signed in"));
    await waitFor(() => expect(calls("agent_accounts_list")).toContainEqual({ harness: "claude" }));
    const panel = within(agentDetails());
    expect(panel.getByRole("radio", { name: /Claude subscription/, checked: true })).toBeTruthy();
    expect(row("Login")).toBe("Claude Max · ada@example.com");
    expect(panel.queryByRole("region", { name: /Accounts/ })).toBeNull();
    expect(panel.queryByRole("list", { name: "Claude Code accounts" })).toBeNull();
    expect(panel.queryByText("Default")).toBeNull();
    expect(panel.getByRole("button", { name: "Add account" })).toBeTruthy();
  });

  it("asks for accounts only for the agents that have them", async () => {
    show([claude, opencode]);
    await waitFor(() => expect(statusLine().textContent).toBe("Signed in"));
    openAgent("opencode");
    await waitFor(() => expect(statusLine().textContent).toBe("Not installed"));
    expect(screen.queryByRole("button", { name: "Add account" })).toBeNull();
    const asked = calls("agent_accounts_list").map((args) => (args as { harness: string }).harness);
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every((harness) => harness === "claude")).toBe(true);
  });

  it("lists nothing for an agent without accounts: no command, no view", async () => {
    const { result } = renderHook(() => useAgentAccountsView(null, 1));
    await act(async () => { await result.current.reload(); });
    expect(result.current.view).toBeNull();
    expect(result.current.error).toBeNull();
    expect(calls("agent_accounts_list")).toHaveLength(0);
  });

  it("keeps the PRO-306 key choice as it was while the saved key is the only other account", async () => {
    logins.claude = { ...logins.claude, mode: "api_key", saved: { masked: MASKED, savedAt: "2026-11-11T09:00:00Z" }, verified: { ok: true, checkedAt: new Date().toISOString() } };
    show();
    await waitFor(() => expect(statusLine().textContent).toBe("Using an API key · verified just now"));
    expect(screen.getByRole("radio", { name: /API key/, checked: true })).toBeTruthy();
    expect(screen.queryByRole("list", { name: "Claude Code accounts" })).toBeNull();
  });
});

describe("Agents · a line and its details say the same (PRO-170)", () => {
  const answer = (state: AgentReadiness["state"]): AgentReadiness => ({ state, checkedAt: "2026-11-05T16:00:00Z", version: state === "missing" ? null : "0.166.0" });

  it("follows one probe through missing → installed → ready", async () => {
    readiness.codex = answer("missing");
    show([{ ...codex, available: false, path: undefined }]);
    await waitFor(() => expect(screen.getByRole("button", { name: "Codex: Not installed" })).toBeTruthy());
    expect(statusLine().textContent).toBe("Not installed");
    expect(screen.getByRole("button", { name: "Install Codex and sign in" })).toBeTruthy();

    readiness.codex = answer("signed_out");
    act(() => window.dispatchEvent(new Event("focus")));
    await waitFor(() => expect(screen.getByRole("button", { name: "Codex: Sign in required" })).toBeTruthy());
    expect(statusLine().textContent).toBe("Sign in required");
    expect(screen.queryByRole("button", { name: "Install Codex and sign in" })).toBeNull();
    expect(screen.getByRole("button", { name: "Sign in to Codex" })).toBeTruthy();

    readiness.codex = answer("ready");
    act(() => window.dispatchEvent(new Event("focus")));
    await waitFor(() => expect(screen.getByRole("button", { name: "Codex: Signed in" })).toBeTruthy());
    expect(statusLine().textContent).toBe("Signed in");
    expect(screen.queryByRole("button", { name: "Sign in to Codex" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Codex setup" })).toBeNull();
  });

  it("checks again on Refresh, re-reading the installed agents", async () => {
    show([claude]);
    await waitFor(() => expect(statusLine().textContent).toBe("Signed in"));
    readiness.claude = answer("missing");
    fireEvent.click(within(statusLine().parentElement!).getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(statusLine().textContent).toBe("Not installed"));
    expect(refreshHarnesses).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: "Claude Code: Not installed" })).toBeTruthy();
  });

  it("shows agents without a key choice with their status and setup only", async () => {
    show([claude, opencode]);
    openAgent("opencode");
    await waitFor(() => expect(statusLine().textContent).toBe("Not installed"));
    expect(screen.queryByRole("radiogroup")).toBeNull();
    expect(screen.getByRole("region", { name: "OpenCode setup" })).toBeTruthy();
    expect(calls("agent_login_status").every((args) => (args as { harness: string }).harness !== "opencode")).toBe(true);
  });
});

describe("Agents · custom ACP agents", () => {
  const mine: CustomAgent = { id: "acp:my-agent", name: "My Agent", command: "/opt/agents/my-agent", args: ["acp"], env: { MY_TOKEN: "t", OTHER: "o" } };
  const myHarness: HarnessInfo = { id: "acp:my-agent", name: "My Agent", binary: "my-agent", available: true, path: "/opt/agents/my-agent", installHint: "", installUrl: "", caps: { ...caps, images: false } };
  const addButton = () => screen.queryByRole("button", { name: /Add an ACP agent/ });
  const dialog = () => screen.getByRole("dialog");
  const type = (label: string, value: string) => fireEvent.change(within(dialog()).getByLabelText(label), { target: { value } });
  const save = () => fireEvent.click(within(dialog()).getByRole("button", { name: /Save/ }));
  const alert = () => within(dialog()).getByRole("alert").textContent;

  it("offers to add one only while the Experimental switch is on", async () => {
    show();
    await waitFor(() => expect(calls("experimental_settings").length).toBeGreaterThan(0));
    expect(addButton()).toBeNull();
    cleanup();
    resetExperimentalSettingsForTests();
    experimentalSwitches = { customAgents: true };
    show();
    expect(await screen.findByRole("button", { name: /Add an ACP agent/ })).toBeTruthy();
  });

  it("says what is wrong before asking, then sends the agent as entered", async () => {
    experimentalSwitches = { customAgents: true };
    approval = mine;
    show();
    fireEvent.click(await screen.findByRole("button", { name: /Add an ACP agent/ }));
    save();
    expect(alert()).toBe("Give the agent a name.");
    type("Name", "x".repeat(41));
    save();
    expect(alert()).toContain("40 characters");
    type("Name", " codex ");
    save();
    expect(alert()).toContain("built in");
    type("Name", "My Agent");
    save();
    expect(alert()).toContain("full path");
    type("Command", "my-agent");
    save();
    expect(alert()).toBe("my-agent is not a full path.");
    type("Command", "/opt/agents/my-agent");
    type("Arguments", "acp\n\n  --verbose  \n");
    type("Variables", "PATH=/usr/bin");
    save();
    expect(alert()).toContain("PATH is set by TerminalX");
    type("Variables", "1TOKEN=x");
    save();
    expect(alert()).toContain("not a variable name");
    type("Variables", "MY_TOKEN");
    save();
    expect(alert()).toContain("NAME=value");
    type("Variables", "TERMINALX_PORT=1");
    save();
    expect(alert()).toContain("set by TerminalX");
    type("Variables", "My_Var=1\nMY_VAR=2");
    save();
    expect(alert()).toContain("given twice");
    type("Arguments", Array.from({ length: 13 }, (_, i) => `a${i}`).join("\n"));
    save();
    expect(alert()).toContain("at most 12 arguments");
    type("Arguments", "acp\n\n  --verbose  \n");
    expect(dialog().textContent).toContain("Values are saved in TerminalX's settings file. Don't put secrets here.");
    expect(calls("custom_agent_save")).toEqual([]);
    type("Variables", "MY_TOKEN=a=b\n\nOTHER=");
    save();
    await waitFor(() => expect(calls("custom_agent_save")).toEqual([{ agent: { name: "My Agent", command: "/opt/agents/my-agent", args: ["acp", "--verbose"], env: { MY_TOKEN: "a=b", OTHER: "" } } }]));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(refreshHarnesses).toHaveBeenCalled();
  });

  it("keeps the dialog open when the agent is not approved", async () => {
    experimentalSwitches = { customAgents: true };
    approval = null;
    show();
    fireEvent.click(await screen.findByRole("button", { name: /Add an ACP agent/ }));
    type("Name", "My Agent");
    type("Command", "/opt/agents/my-agent");
    save();
    await waitFor(() => expect(alert()).toBe("Not approved, so nothing was saved."));
    expect(refreshHarnesses).not.toHaveBeenCalled();
  });

  it("shows the agent's command, arguments and variable names, and removes it", async () => {
    experimentalSwitches = { customAgents: true };
    customAgentList = [{ ...mine, approved: true }];
    readiness["acp:my-agent"] = { state: "ready", checkedAt: "2026-11-11T10:00:00Z", version: null };
    show([claude, codex, myHarness]);
    openAgent("acp:my-agent");
    await waitFor(() => expect(row("Command")).toBe("/opt/agents/my-agent"));
    expect(row("Arguments")).toBe("acp");
    expect(row("Variables")).toBe("MY_TOKEN, OTHER");
    expect(statusLine().textContent).toBe("Program found");
    expect(within(agentDetails()).getByRole("button", { name: /Edit/ })).toBeTruthy();
    fireEvent.click(within(agentDetails()).getByRole("button", { name: /Remove/ }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(calls("custom_agent_remove")).toEqual([{ id: "acp:my-agent" }]));
    expect(refreshHarnesses).toHaveBeenCalled();
  });

  it("shows an agent that is not approved as it is, and approves it again on request", async () => {
    experimentalSwitches = { customAgents: true };
    customAgentList = [{ ...mine, approved: false }];
    approval = mine;
    readiness["acp:my-agent"] = { state: "ready", checkedAt: "2026-11-11T10:00:00Z", version: null };
    show([claude, codex, myHarness]);
    openAgent("acp:my-agent");
    const note = await screen.findByRole("note");
    expect(note.textContent).toContain("Not approved — approve it again");
    fireEvent.click(within(note).getByRole("button", { name: /Approve/ }));
    await waitFor(() => expect(calls("custom_agent_save")).toEqual([{ agent: { id: "acp:my-agent", name: "My Agent", command: "/opt/agents/my-agent", args: ["acp"], env: { MY_TOKEN: "t", OTHER: "o" } } }]));
    await waitFor(() => expect(screen.queryByRole("note")).toBeNull());
    expect(refreshHarnesses).toHaveBeenCalled();
  });

  it("lists each agent as a line with its state and account, all closed, and opens one at a time", async () => {
    show([claude, codex, opencode], { closed: true });
    const lines = within(screen.getByRole("list", { name: "Agents" }));
    expect((await lines.findByRole("button", { name: "Claude Code: Signed in" })).textContent).toContain("ada@example.com");
    expect(lines.getAllByRole("button").every((line) => line.getAttribute("aria-expanded") === "false")).toBe(true);
    // Nothing is asked about an agent's accounts until its details are looked at.
    expect(calls("agent_accounts_list")).toEqual([]);

    fireEvent.click(lines.getByRole("button", { name: /^Claude Code/ }));
    expect(screen.getByRole("region", { name: "Claude Code" })).toBeTruthy();
    fireEvent.click(lines.getByRole("button", { name: /^Codex/ }));
    expect(screen.getByRole("region", { name: "Codex" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Claude Code" })).toBeNull();
    fireEvent.click(lines.getByRole("button", { name: /^Codex/ }));
    expect(screen.queryByRole("region", { name: "Codex" })).toBeNull();
  });

  it("keeps agents that are not installed in a fold of their own", () => {
    show([claude, { ...opencode, available: false }], { closed: true });
    expect(screen.queryByRole("button", { name: /^OpenCode/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "More agents to install" }));
    expect(within(screen.getByRole("list", { name: "Agents to install" })).getByRole("button", { name: /^OpenCode/ })).toBeTruthy();
  });

  it("opens the agent whose details hold the setting a link asked for", () => {
    render(<AgentsPanel harnesses={[claude, codex, opencode]} checkRun={0} busy={false} onRecheck={() => {}} row="agents.opencodeProviders" openRequest={1} />);
    expect(document.querySelector('[data-harness-row="opencode"]')?.getAttribute("aria-expanded")).toBe("true");
    cleanup();
    render(<AgentsPanel harnesses={[claude, codex]} checkRun={0} busy={false} onRecheck={() => {}} row="agents.executable" openRequest={1} />);
    expect(document.querySelector('[data-harness-row="claude"]')?.getAttribute("aria-expanded")).toBe("true");
  });

  it("opens the agent the link was about, and the first one when that agent is not there", () => {
    render(<AgentsPanel harnesses={[claude, codex]} checkRun={0} busy={false} onRecheck={() => {}} row="agents.executable" rowAgent="codex" openRequest={1} />);
    expect(document.querySelector('[data-harness-row="codex"]')?.getAttribute("aria-expanded")).toBe("true");
    expect(document.querySelector('[data-harness-row="claude"]')?.getAttribute("aria-expanded")).toBe("false");
    cleanup();
    render(<AgentsPanel harnesses={[claude]} checkRun={0} busy={false} onRecheck={() => {}} row="agents.executable" rowAgent="codex" openRequest={1} />);
    expect(document.querySelector('[data-harness-row="claude"]')?.getAttribute("aria-expanded")).toBe("true");
  });
});
