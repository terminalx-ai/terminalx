import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SkillsView } from "./SkillsView";
import type { DiscoveredSkill } from "@/types/skills";
import type { McpListing } from "@/lib/mcpServers";
import type { GoogleOAuthConfig, GooglePluginAccount, PluginApiKeyAccount } from "@/lib/googlePluginAuth";

const list = vi.hoisted(() => vi.fn(async (): Promise<DiscoveredSkill[]> => []));
const detail = vi.hoisted(() => vi.fn(async () => ({
  markdown: "# Sample Skill\n\nDetailed guidance.",
  files: [{ name: "SKILL.md", path: "SKILL.md", isDir: false, executable: false }],
  executableFiles: [],
})));
const mcpList = vi.hoisted(() => vi.fn(async (): Promise<McpListing> => ({ servers: [], callbackUrl: "http://127.0.0.1:4321/callback", problems: [] })));
const mcpSave = vi.hoisted(() => vi.fn(async (): Promise<McpListing> => ({ servers: [], callbackUrl: "http://127.0.0.1:4321/callback", problems: [] })));
const mcpSignIn = vi.hoisted(() => vi.fn(async (): Promise<McpListing> => ({ servers: [], callbackUrl: "http://127.0.0.1:4321/callback", problems: [] })));
const mcpSignOut = vi.hoisted(() => vi.fn(async (): Promise<McpListing> => ({ servers: [], callbackUrl: "http://127.0.0.1:4321/callback", problems: [] })));
const mcpSetOff = vi.hoisted(() => vi.fn(async (): Promise<McpListing> => ({ servers: [], callbackUrl: "http://127.0.0.1:4321/callback", problems: [] })));
const mcpRemove = vi.hoisted(() => vi.fn(async (): Promise<McpListing> => ({ servers: [], callbackUrl: "http://127.0.0.1:4321/callback", problems: [] })));
const mcpCheck = vi.hoisted(() => vi.fn(async () => ({ state: "connected" as const })));
const googleList = vi.hoisted(() => vi.fn(async (): Promise<GooglePluginAccount[]> => []));
const googleGetOAuthConfig = vi.hoisted(() => vi.fn(async (): Promise<GoogleOAuthConfig> => ({
  configured: true,
  source: "env",
  clientIdMasked: "123456…7890.apps.googleusercontent.com",
  hasClientSecret: true,
  hasCustomSaved: false,
})));
const googleSaveOAuthConfig = vi.hoisted(() => vi.fn(async (): Promise<GoogleOAuthConfig> => ({
  configured: true,
  source: "custom",
  clientIdMasked: "987654…3210.apps.googleusercontent.com",
  hasClientSecret: true,
  hasCustomSaved: true,
})));
const googleClearOAuthConfig = vi.hoisted(() => vi.fn(async (): Promise<GoogleOAuthConfig> => ({
  configured: false,
  source: "none",
  clientIdMasked: null,
  hasClientSecret: false,
  hasCustomSaved: false,
})));
const googleSignIn = vi.hoisted(() => vi.fn(async (): Promise<GooglePluginAccount[]> => []));
const googleSetLabel = vi.hoisted(() => vi.fn(async (): Promise<GooglePluginAccount[]> => []));
const googleSignOut = vi.hoisted(() => vi.fn(async (): Promise<GooglePluginAccount[]> => []));
const googleSyncRuntime = vi.hoisted(() => vi.fn(async () => {}));
const buildWithGoogleSyncRuntime = vi.hoisted(() => vi.fn(async () => {}));
const designCreativeMediaSyncRuntime = vi.hoisted(() => vi.fn(async () => {}));
const scienceSyncRuntime = vi.hoisted(() => vi.fn(async () => {}));
const apiKeysList = vi.hoisted(() => vi.fn(async (): Promise<PluginApiKeyAccount[]> => []));
const apiKeysSave = vi.hoisted(() => vi.fn(async (): Promise<PluginApiKeyAccount[]> => []));
const apiKeysRemove = vi.hoisted(() => vi.fn(async (): Promise<PluginApiKeyAccount[]> => []));
const openNewSessionWithPrompt = vi.hoisted(() => vi.fn());
const revealItemInDir = vi.hoisted(() => vi.fn(async () => {}));
const openUrl = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir, openUrl }));
vi.mock("@/lib/sessions", async (original) => ({
  ...(await original<typeof import("@/lib/sessions")>()),
  openNewSessionWithPrompt,
}));
vi.mock("@/lib/googlePluginAuth", () => ({
  googlePluginAuth: {
    list: googleList,
    getOAuthConfig: googleGetOAuthConfig,
    saveOAuthConfig: googleSaveOAuthConfig,
    clearOAuthConfig: googleClearOAuthConfig,
    signIn: googleSignIn,
    setLabel: googleSetLabel,
    signOut: googleSignOut,
    syncRuntime: googleSyncRuntime,
    syncBuildWithGoogleRuntime: buildWithGoogleSyncRuntime,
    syncDesignCreativeMediaRuntime: designCreativeMediaSyncRuntime,
    syncScienceRuntime: scienceSyncRuntime,
  },
  pluginApiKeys: {
    list: apiKeysList,
    save: apiKeysSave,
    remove: apiKeysRemove,
  },
}));
vi.mock("@/lib/api", async (original) => ({
  ...(await original<typeof import("@/lib/api")>()),
  skills: { list, detail },
}));
vi.mock("@/lib/mcpServers", async (original) => {
  const mod = await original<typeof import("@/lib/mcpServers")>();
  return {
    ...mod,
    mcp: {
      ...mod.mcp,
      list: mcpList,
      save: mcpSave,
      signIn: mcpSignIn,
      signOut: mcpSignOut,
      setOff: mcpSetOff,
      remove: mcpRemove,
      check: mcpCheck,
    },
  };
});

beforeEach(() => {
  window.localStorage.clear();
  list.mockReset().mockResolvedValue([]);
  detail.mockClear();
  mcpList.mockReset().mockResolvedValue({ servers: [], callbackUrl: "http://127.0.0.1:4321/callback", problems: [] });
  mcpSave.mockReset().mockResolvedValue({ servers: [], callbackUrl: "http://127.0.0.1:4321/callback", problems: [] });
  mcpSignIn.mockReset().mockResolvedValue({ servers: [], callbackUrl: "http://127.0.0.1:4321/callback", problems: [] });
  mcpSignOut.mockReset().mockResolvedValue({ servers: [], callbackUrl: "http://127.0.0.1:4321/callback", problems: [] });
  mcpSetOff.mockReset().mockResolvedValue({ servers: [], callbackUrl: "http://127.0.0.1:4321/callback", problems: [] });
  mcpRemove.mockReset().mockResolvedValue({ servers: [], callbackUrl: "http://127.0.0.1:4321/callback", problems: [] });
  mcpCheck.mockReset().mockResolvedValue({ state: "connected" });
  googleList.mockReset().mockResolvedValue([]);
  googleGetOAuthConfig.mockReset().mockResolvedValue({
    configured: true,
    source: "env",
    clientIdMasked: "123456…7890.apps.googleusercontent.com",
    hasClientSecret: true,
    hasCustomSaved: false,
  });
  googleSaveOAuthConfig.mockReset().mockResolvedValue({
    configured: true,
    source: "custom",
    clientIdMasked: "987654…3210.apps.googleusercontent.com",
    hasClientSecret: true,
    hasCustomSaved: true,
  });
  googleClearOAuthConfig.mockReset().mockResolvedValue({
    configured: false,
    source: "none",
    clientIdMasked: null,
    hasClientSecret: false,
    hasCustomSaved: false,
  });
  googleSignIn.mockReset().mockResolvedValue([]);
  googleSetLabel.mockReset().mockResolvedValue([]);
  googleSignOut.mockReset().mockResolvedValue([]);
  googleSyncRuntime.mockReset().mockResolvedValue(undefined);
  buildWithGoogleSyncRuntime.mockReset().mockResolvedValue(undefined);
  designCreativeMediaSyncRuntime.mockReset().mockResolvedValue(undefined);
  scienceSyncRuntime.mockReset().mockResolvedValue(undefined);
  apiKeysList.mockReset().mockResolvedValue([]);
  apiKeysSave.mockReset().mockResolvedValue([]);
  apiKeysRemove.mockReset().mockResolvedValue([]);
  openNewSessionWithPrompt.mockReset();
  revealItemInDir.mockReset().mockResolvedValue(undefined);
  openUrl.mockReset().mockResolvedValue(undefined);
});
afterEach(cleanup);

it("offers a refresh in the empty centered state using the existing discovery flow", async () => {
  render(<TooltipProvider><SkillsView projectPath="/repo" initialAgent={null} /></TooltipProvider>);
  const heading = await screen.findByRole("heading", { name: "Skills", level: 2 });
  expect(heading).toBeTruthy();
  await waitFor(() => expect(list).toHaveBeenCalledWith("/repo", false));
  fireEvent.click(within(heading.parentElement!).getByRole("button", { name: "Refresh skills" }));
  await waitFor(() => expect(list).toHaveBeenCalledWith("/repo", true));
});

it("renders centered Plugins with Marketplace | Installed toggle, compact categories, and hidden filter popover", async () => {
  render(<TooltipProvider><SkillsView projectPath="/repo" initialAgent={null} /></TooltipProvider>);
  expect(screen.getByRole("heading", { name: "Plugins", level: 1 })).toBeTruthy();
  const installedTab = screen.getByRole("tab", { name: "Installed" });
  const marketplaceTab = screen.getByRole("tab", { name: "Marketplace" });
  expect(installedTab.getAttribute("aria-selected")).toBe("true");
  expect(marketplaceTab.getAttribute("aria-selected")).toBe("false");
  expect(screen.getByRole("button", { name: /^All/ })).toBeTruthy();
  expect(screen.getByRole("button", { name: /^Skills/ })).toBeTruthy();
  expect(screen.getByRole("button", { name: /^Plugins/ })).toBeTruthy();
  expect(screen.getByRole("button", { name: /^MCP/ })).toBeTruthy();
  // Secondary agent/source chips are tucked inside the Filter popover by default.
  expect(screen.queryByTestId("customizations-filter-popover")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Filter by agent or source" }));
  expect(screen.getByTestId("customizations-filter-popover")).toBeTruthy();

  fireEvent.click(marketplaceTab);
  expect(marketplaceTab.getAttribute("aria-selected")).toBe("true");
  expect(screen.getByTestId("customizations-marketplace")).toBeTruthy();
  // Google Workspace catalog section renders in the marketplace.
  expect(screen.getByRole("heading", { name: "Google Workspace", level: 2 })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Add Google Docs" })).toBeTruthy();
  await waitFor(() => expect(list).toHaveBeenCalledWith("/repo", false));
});

it("expands a skill card inline without a blank 2-column split", async () => {
  list.mockResolvedValue([
    {
      name: "swarm-helper",
      description: "Coordinate parallel workers cleanly.",
      source: "plugin",
      sourceLabel: "built-in",
      agents: ["claude"],
      roots: ["/repo/.claude/skills"],
      dirPath: "/repo/.claude/skills/swarm-helper",
      skillFilePath: "/repo/.claude/skills/swarm-helper/SKILL.md",
      updatedAt: "2026-01-01T00:00:00Z",
      hasExecutables: false,
    },
  ]);
  render(<TooltipProvider><SkillsView projectPath="/repo" initialAgent={null} /></TooltipProvider>);
  const cardButton = await screen.findByRole("button", { name: /swarm-helper/ });
  expect(cardButton.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(cardButton);
  expect(cardButton.getAttribute("aria-expanded")).toBe("true");
  await waitFor(() => expect(detail).toHaveBeenCalledWith("/repo/.claude/skills/swarm-helper"));
  expect(await screen.findByText("Detailed guidance.")).toBeTruthy();
});

it("auto-collapses empty Plugins, avoids blank source badges, and supports keyboard search/tab navigation", async () => {
  list.mockResolvedValue([
    {
      name: "onyx-design-audit",
      description: "Verify semantic type scale and contrast tokens.",
      // Unknown source string simulates custom/project-scoped discovery metadata
      source: "project" as DiscoveredSkill["source"],
      sourceLabel: "project",
      agents: ["claude", "codex"],
      roots: ["/repo/.agents/skills"],
      dirPath: "/repo/.agents/skills/onyx-design-audit",
      skillFilePath: "/repo/.agents/skills/onyx-design-audit/SKILL.md",
      updatedAt: "2026-01-01T00:00:00Z",
      hasExecutables: false,
    },
  ]);
  render(<TooltipProvider><SkillsView projectPath="/repo" initialAgent={null} /></TooltipProvider>);
  const cardButton = await screen.findByRole("button", { name: /onyx-design-audit/ });
  expect(cardButton).toBeTruthy();

  // Empty Plugins section auto-collapses so Skills & Rules leads cleanly.
  expect(within(screen.getByRole("region", { name: "Plugins" })).getByRole("button", { name: /^Plugins/ }).getAttribute("aria-expanded")).toBe("false");
  expect(within(screen.getByRole("region", { name: "Skills & Rules" })).getByRole("button", { name: /^Skills & Rules/ }).getAttribute("aria-expanded")).toBe("true");

  // Source badge renders readable fallback text rather than an empty pill.
  const badge = screen.getByTestId("skill-source-badge");
  expect(badge.textContent?.trim()).toBe("Project");

  // '/' focuses search, unmatched query shows borderless empty state with Reset filters, Escape clears search.
  const search = screen.getByLabelText("Search customizations") as HTMLInputElement;
  fireEvent.keyDown(window, { key: "/" });
  expect(document.activeElement).toBe(search);
  fireEvent.change(search, { target: { value: "nonexistent-skill" } });
  expect(screen.getByTestId("customizations-empty-filter")).toBeTruthy();
  fireEvent.keyDown(search, { key: "Escape" });
  expect(search.value).toBe("");
  expect(await screen.findByRole("button", { name: /onyx-design-audit/ })).toBeTruthy();

  // ArrowLeft / ArrowRight switch Marketplace | Installed tabs cleanly.
  const installedTab = screen.getByRole("tab", { name: "Installed" });
  installedTab.focus();
  fireEvent.keyDown(installedTab, { key: "ArrowLeft" });
  expect(screen.getByRole("tab", { name: "Marketplace" }).getAttribute("aria-selected")).toBe("true");
  fireEvent.keyDown(screen.getByRole("tab", { name: "Marketplace" }), { key: "ArrowRight" });
  expect(installedTab.getAttribute("aria-selected")).toBe("true");
});

it("extracts project basename cleanly from Windows backslash paths in empty state", async () => {
  list.mockResolvedValue([]);
  render(<TooltipProvider><SkillsView projectPath="C:\\Users\\Dev\\onyx-app" initialAgent={null} /></TooltipProvider>);
  expect(await screen.findByText(/No skills or plugins discovered yet for onyx-app\./)).toBeTruthy();
});

it("renders official Google brand logos, runs loopback Google OAuth on Add, and exposes in-page detail & Disable/Remove menu", async () => {
  mcpList.mockResolvedValue({
    servers: [
      {
        key: "local/figma",
        name: "figma",
        target: "https://mcp.figma.com/mcp",
        auth: "oauth",
        headerNames: [],
        agents: { claudeCode: true, codex: true },
        sharedBy: null,
        off: false,
        shadowed: false,
        offer: null,
        clash: false,
        hasSecret: false,
        clientId: null,
      },
    ],
    callbackUrl: "http://127.0.0.1:4321/callback",
    problems: [],
  });
  const primaryAccount: GooglePluginAccount = {
    email: "gopal.t.gmail@gmail.com",
    name: "Gopal",
    label: null,
    scopes: ["https://www.googleapis.com/auth/documents"],
    connectedAtMs: 1000,
  };
  const workAccount: GooglePluginAccount = {
    email: "work@company.com",
    name: "Work",
    label: null,
    scopes: ["https://www.googleapis.com/auth/documents"],
    connectedAtMs: 2000,
  };
  googleSignIn.mockResolvedValueOnce([primaryAccount]).mockResolvedValueOnce([primaryAccount, workAccount]);
  googleSetLabel.mockResolvedValueOnce([{ ...primaryAccount, label: "personal" }, workAccount]);
  googleSignOut.mockResolvedValueOnce([workAccount]);

  const { container } = render(<TooltipProvider><SkillsView projectPath="/repo" initialAgent={null} /></TooltipProvider>);
  fireEvent.click(screen.getByRole("tab", { name: "Marketplace" }));

  // Official multicolor SVG logos render for Google Workspace plugins.
  expect(container.querySelector('[data-plugin-logo="google-docs"]')).toBeTruthy();
  expect(container.querySelector('[data-plugin-logo="google-sheets"]')).toBeTruthy();
  expect(container.querySelector('[data-plugin-logo="google-slides"]')).toBeTruthy();
  expect(container.querySelector('[data-plugin-logo="google-drive"]')).toBeTruthy();
  expect(container.querySelector('[data-plugin-logo="google-calendar"]')).toBeTruthy();
  expect(container.querySelector('[data-plugin-logo="gmail"]')).toBeTruthy();

  // Clicking + on Google Docs triggers real loopback Google OAuth, syncs SKILL.md/MCP runtime, and opens Accounts.
  fireEvent.click(screen.getByRole("button", { name: "Add Google Docs" }));
  expect(googleSignIn).toHaveBeenCalledWith(expect.arrayContaining(["https://www.googleapis.com/auth/documents"]));
  await waitFor(() => expect(googleSyncRuntime).toHaveBeenCalledWith(["google-docs"]));
  const detailPage = screen.getByTestId("plugin-detail-page");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(within(detailPage).getByRole("heading", { name: "Google Docs", level: 1 })).toBeTruthy();
  expect(within(within(detailPage).getByRole("navigation", { name: "Breadcrumb" })).getByText("gdocs")).toBeTruthy();

  // Once OAuth finishes, Accounts tab automatically flips to CONNECTED with the real Gmail address.
  await waitFor(() => expect(within(detailPage).getByTestId("plugin-auth-status").textContent).toBe("CONNECTED"));
  expect(within(detailPage).getByTestId("plugin-auth-card").textContent).toContain("Used for: gdocs (CLI)");
  expect(within(detailPage).getByTestId("plugin-auth-card").textContent).toContain("docs.googleapis.com");
  expect(within(detailPage).getByTestId("plugin-account-row").textContent).toContain("gopal.t.gmail@gmail.com");

  // Add account triggers loopback Google OAuth again to attach a second Google account.
  fireEvent.click(within(detailPage).getByRole("button", { name: "Add account" }));
  await waitFor(() => expect(within(detailPage).getAllByTestId("plugin-account-row")).toHaveLength(2));

  // Add label persists through Keychain command; Sign out removes the account.
  fireEvent.click(within(detailPage).getAllByRole("button", { name: "Add label" })[0]);
  fireEvent.change(within(detailPage).getByLabelText("Label for gopal.t.gmail@gmail.com"), { target: { value: "personal" } });
  fireEvent.click(within(detailPage).getByRole("button", { name: "Save" }));
  await waitFor(() => expect(googleSetLabel).toHaveBeenCalledWith("gopal.t.gmail@gmail.com", "personal"));
  fireEvent.click(within(detailPage).getAllByRole("button", { name: "Sign out" })[0]);
  await waitFor(() => expect(googleSignOut).toHaveBeenCalledWith("gopal.t.gmail@gmail.com"));

  // Overview shows rich docs table, /gdocs command, dual-segment context usage, and version; MCP tab exposes google-workspace tools.
  fireEvent.click(within(detailPage).getByRole("tab", { name: "Overview" }));
  expect(within(detailPage).getByTestId("plugin-overview-doc")).toBeTruthy();
  expect(within(detailPage).getByText("/gdocs")).toBeTruthy();
  expect(within(detailPage).getByText("0.0.10")).toBeTruthy();

  fireEvent.click(within(detailPage).getByRole("tab", { name: "MCP" }));
  const mcpTab = within(detailPage).getByTestId("plugin-mcp-tab");
  expect(within(mcpTab).getByText("google-workspace")).toBeTruthy();
  fireEvent.click(within(mcpTab).getByRole("button", { name: /3 tools enabled/ }));
  expect(within(mcpTab).getByText("gdocs_get")).toBeTruthy();
  expect(within(mcpTab).getByText("gdocs_create")).toBeTruthy();
  expect(within(mcpTab).getByText("gdocs_append")).toBeTruthy();

  // Three-dot menu exposes Disable and Remove actions.
  const menuTrigger = within(detailPage).getByRole("button", { name: "More options for Google Docs" });
  fireEvent.pointerDown(menuTrigger, { button: 0, ctrlKey: false });
  fireEvent.click(menuTrigger);
  const disableItem = await screen.findByRole("menuitem", { name: "Disable" });
  expect(screen.getByRole("menuitem", { name: "Remove" })).toBeTruthy();
  fireEvent.click(disableItem);
  expect(within(detailPage).getByTestId("plugin-detail-status").textContent).toBe("Disabled");
  await waitFor(() => expect(googleSyncRuntime).toHaveBeenCalledWith([]));

  // Re-opening the three-dot menu offers Enable and Remove; Remove reverts to Add.
  fireEvent.pointerDown(menuTrigger, { button: 0, ctrlKey: false });
  fireEvent.click(menuTrigger);
  expect(await screen.findByRole("menuitem", { name: "Enable" })).toBeTruthy();
  fireEvent.click(screen.getByRole("menuitem", { name: "Remove" }));
  expect(within(detailPage).getByRole("button", { name: "Add" })).toBeTruthy();

  // Returning via breadcrumb keeps the connected Google account, so adding Google Sheets swaps + to ⋮ without re-prompting OAuth.
  fireEvent.click(within(detailPage).getByRole("button", { name: "Plugins" }));
  expect(screen.getByTestId("customizations-marketplace")).toBeTruthy();
  googleSignIn.mockClear();
  fireEvent.click(screen.getByRole("button", { name: "Add Google Sheets" }));
  expect(googleSignIn).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "More options for Google Sheets" })).toBeTruthy();

  // Opening an un-added Google plugin (Google Slides) when Google is signed in shows NOT ADDED (not CONNECTED) until added.
  fireEvent.click(screen.getByRole("button", { name: /^Google Slides/ }));
  const slidesDetail = screen.getByTestId("plugin-detail-page");
  fireEvent.click(within(slidesDetail).getByRole("tab", { name: "Accounts" }));
  expect(within(slidesDetail).getByTestId("plugin-auth-status").textContent).toBe("NOT ADDED");
  fireEvent.click(within(slidesDetail).getByRole("button", { name: "Add Google Slides" }));
  expect(within(slidesDetail).getByTestId("plugin-detail-status").textContent).toBe("Added");
  expect(within(slidesDetail).getByTestId("plugin-auth-status").textContent).toBe("CONNECTED");
});

/* Non-Google-Workspace catalog shelves are commented out for this release; re-enable alongside pluginCatalog.ts.
it("wires MCP-backed Marketplace plugins directly to mcp.save, mcp.signIn, mcp.setOff, mcp.remove, and bearer dialog", async () => {
  const savedSentry = {
    key: "local/sentry",
    name: "sentry",
    target: "https://mcp.sentry.dev/mcp",
    auth: "oauth" as const,
    headerNames: [],
    agents: { claudeCode: true, codex: true },
    sharedBy: null,
    off: false,
    shadowed: false,
    offer: null,
    clash: false,
    hasSecret: false,
    clientId: null,
  };
  const signedSentry = { ...savedSentry, hasSecret: true };
  const disabledSentry = { ...signedSentry, off: true };

  mcpSave.mockResolvedValueOnce({ servers: [savedSentry], callbackUrl: "http://127.0.0.1:4321/callback", problems: [] });
  mcpSignIn.mockResolvedValueOnce({ servers: [signedSentry], callbackUrl: "http://127.0.0.1:4321/callback", problems: [] });
  mcpSetOff.mockResolvedValueOnce({ servers: [disabledSentry], callbackUrl: "http://127.0.0.1:4321/callback", problems: [] });
  mcpRemove.mockResolvedValueOnce({ servers: [], callbackUrl: "http://127.0.0.1:4321/callback", problems: [] });

  render(<TooltipProvider><SkillsView projectPath="/repo" initialAgent={null} /></TooltipProvider>);
  fireEvent.click(screen.getByRole("tab", { name: "Marketplace" }));

  // OAuth MCP plugin (Sentry): clicking + saves the MCP server, runs mcp.signIn, and shows CONNECTED in Accounts.
  fireEvent.click(screen.getByRole("button", { name: "Add Sentry" }));
  await waitFor(() => expect(mcpSave).toHaveBeenCalledWith(expect.objectContaining({
    name: "sentry",
    target: "https://mcp.sentry.dev/mcp",
    auth: "oauth",
  })));
  await waitFor(() => expect(mcpSignIn).toHaveBeenCalledWith("local/sentry"));
  const detailPage = screen.getByTestId("plugin-detail-page");
  await waitFor(() => expect(within(detailPage).getByTestId("plugin-mcp-status").textContent).toBe("CONNECTED"));

  // Disable and Remove from the three-dot menu invoke mcp.setOff and mcp.remove.
  const menuTrigger = within(detailPage).getByRole("button", { name: "More options for Sentry" });
  fireEvent.pointerDown(menuTrigger, { button: 0, ctrlKey: false });
  fireEvent.click(menuTrigger);
  fireEvent.click(await screen.findByRole("menuitem", { name: "Disable" }));
  await waitFor(() => expect(mcpSetOff).toHaveBeenCalledWith("local/sentry", true));

  fireEvent.pointerDown(menuTrigger, { button: 0, ctrlKey: false });
  fireEvent.click(menuTrigger);
  fireEvent.click(await screen.findByRole("menuitem", { name: "Remove" }));
  await waitFor(() => expect(mcpRemove).toHaveBeenCalledWith("local/sentry"));

  // Bearer-token MCP plugin (GitHub): clicking + opens McpServerDialog pre-filled with GitHub's MCP URL.
  fireEvent.click(within(detailPage).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: "Add GitHub" }));
  expect((await screen.findByLabelText("URL or command") as HTMLInputElement).value).toBe("https://api.githubcopilot.com/mcp/");
});
*/

/* Custom Google OAuth client UI is temporarily commented out in SkillsView.tsx.
it("lets open-source users save and clear a custom BYO Google OAuth Client ID in the Accounts tab", async () => {
  googleGetOAuthConfig.mockResolvedValue({
    configured: false,
    source: "none",
    clientIdMasked: null,
    hasClientSecret: false,
    hasCustomSaved: false,
  });

  render(<TooltipProvider><SkillsView projectPath="/repo" initialAgent={null} /></TooltipProvider>);
  fireEvent.click(screen.getByRole("tab", { name: "Marketplace" }));
  fireEvent.click(screen.getByRole("button", { name: /^Google Docs/ }));

  const detailPage = screen.getByTestId("plugin-detail-page");
  fireEvent.click(within(detailPage).getByRole("tab", { name: "Accounts" }));

  await waitFor(() => expect(within(detailPage).getByTestId("google-oauth-config-source").textContent).toBe("Setup required"));
  expect(within(detailPage).queryByTestId("google-oauth-custom-form")).toBeNull();

  // Open collapsible BYO OAuth client section and save a custom Client ID + Secret.
  fireEvent.click(within(detailPage).getByRole("button", { name: /Custom Google OAuth client/ }));
  const form = within(detailPage).getByTestId("google-oauth-custom-form");
  fireEvent.change(within(form).getByLabelText("Google OAuth Client ID"), {
    target: { value: "9876543210-byoclient3210.apps.googleusercontent.com" },
  });
  fireEvent.change(within(form).getByLabelText("Google OAuth Client Secret"), {
    target: { value: "GOCSPX-my-secret" },
  });
  fireEvent.click(within(form).getByRole("button", { name: "Save client" }));

  await waitFor(() => expect(googleSaveOAuthConfig).toHaveBeenCalledWith(
    "9876543210-byoclient3210.apps.googleusercontent.com",
    "GOCSPX-my-secret",
  ));
  await waitFor(() => expect(within(detailPage).getByTestId("google-oauth-config-source").textContent).toBe("Custom client saved"));
  expect(within(detailPage).getByTestId("google-oauth-masked-id").textContent).toContain("987654…3210.apps.googleusercontent.com");

  // Clear custom client returns to Setup required.
  fireEvent.click(within(detailPage).getByRole("button", { name: "Remove custom client" }));
  await waitFor(() => expect(googleClearOAuthConfig).toHaveBeenCalled());
  await waitFor(() => expect(within(detailPage).getByTestId("google-oauth-config-source").textContent).toBe("Setup required"));
});
*/

it("renders all 15 Build with Google plugins, dynamic Antigravity tabs, Developer footer, and local runtime sync", async () => {
  const { container } = render(<TooltipProvider><SkillsView projectPath="/repo" initialAgent={null} /></TooltipProvider>);
  fireEvent.click(screen.getByRole("tab", { name: "Marketplace" }));

  // Build with Google shelf initially shows only 6 plugins with a "See more" toggle for the remaining 9.
  expect(screen.getByText("Build with Google")).toBeTruthy();
  const initialBuildWithGoogle = [
    "gemini-api",
    "chrome-devtools",
    "android-cli",
    "firebase",
    "robotics",
    "google-antigravity-sdk",
  ];
  const foldedBuildWithGoogle = [
    "google-developer-knowledge",
    "modern-web-guidance",
    "google-maps-platform",
    "dart-flutter",
    "data-agent-kit",
    "google-cloud-developer",
    "google-health-developer",
    "google-home-developer",
    "elephant-goldfish-model",
  ];
  for (const logoName of initialBuildWithGoogle) {
    expect(container.querySelector(`[data-plugin-logo="${logoName}"]`), `missing initial logo for ${logoName}`).toBeTruthy();
  }
  for (const logoName of foldedBuildWithGoogle) {
    expect(container.querySelector(`[data-plugin-logo="${logoName}"]`), `expected ${logoName} folded before See more`).toBeNull();
  }

  fireEvent.click(screen.getByRole("button", { name: "See 9 more" }));
  for (const logoName of foldedBuildWithGoogle) {
    expect(container.querySelector(`[data-plugin-logo="${logoName}"]`), `missing expanded logo for ${logoName}`).toBeTruthy();
  }
  expect(screen.getByRole("button", { name: "See less" })).toBeTruthy();

  // Open Gemini API detail view: all 5 tabs + Developer Google + Version 2.9.0 + Links.
  fireEvent.click(screen.getByRole("button", { name: /^Gemini API/ }));
  const detailPage = screen.getByTestId("plugin-detail-page");
  expect(within(detailPage).getByRole("heading", { name: "Gemini API", level: 1 })).toBeTruthy();
  expect(within(within(detailPage).getByRole("navigation", { name: "Breadcrumb" })).getByText("gemini-api")).toBeTruthy();
  expect(within(detailPage).getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
    "Overview",
    "Accounts",
    "Skills",
    "MCP",
    "Permissions",
  ]);

  // Overview: What's included skills table, MCP server, prerequisites, resources, 5 commands, multi-segment context usage, Developer + Version + Links footer.
  expect(within(detailPage).getByTestId("plugin-overview-doc")).toBeTruthy();
  expect(within(detailPage).getByText("gemini-api-dev")).toBeTruthy();
  expect(within(detailPage).getByText("genie-4-live-world")).toBeTruthy();
  expect(within(detailPage).getByText("1,897 / 20,000 tokens (9.5%)")).toBeTruthy();
  expect(within(detailPage).getByText("Developer")).toBeTruthy();
  expect(within(detailPage).getByText("Google")).toBeTruthy();
  expect(within(detailPage).getByText("2.9.0")).toBeTruthy();
  expect(within(detailPage).getByRole("button", { name: "Website" })).toBeTruthy();
  expect(within(detailPage).getByRole("button", { name: "Repository" })).toBeTruthy();

  // Clicking + Add syncs Build with Google skills & MCP locally without invoking cloud mcp.save.
  fireEvent.click(within(detailPage).getByRole("button", { name: "Add" }));
  expect(within(detailPage).getByTestId("plugin-detail-status").textContent).toBe("Added");
  await waitFor(() => expect(buildWithGoogleSyncRuntime).toHaveBeenCalledWith(["gemini-api"]));
  expect(mcpSave).not.toHaveBeenCalled();

  // Accounts tab: gemini-api-docs NO SIGN-IN NEEDED card.
  fireEvent.click(within(detailPage).getByRole("tab", { name: "Accounts" }));
  const noSignInCard = within(detailPage).getByTestId("plugin-no-signin-card");
  expect(noSignInCard.textContent).toContain("gemini-api-docs");
  expect(noSignInCard.textContent).toContain("NO SIGN-IN NEEDED");
  expect(noSignInCard.textContent).toContain("Used for: gemini-api-docs (MCP)");
  expect(noSignInCard.textContent).toContain("Domains: gemini-api-docs-mcp.dev");

  // Skills tab: all 5 Gemini slash commands.
  fireEvent.click(within(detailPage).getByRole("tab", { name: "Skills" }));
  const skillsTab = within(detailPage).getByTestId("plugin-skills-tab");
  expect(within(skillsTab).getByText("/gemini-api-cli")).toBeTruthy();
  expect(within(skillsTab).getByText("/gemini-api-dev")).toBeTruthy();
  expect(within(skillsTab).getByText("/gemini-live-api-dev")).toBeTruthy();
  expect(within(skillsTab).getByText("/gemini-omni-flash-api")).toBeTruthy();
  expect(within(skillsTab).getByText("/genie-4-live-world")).toBeTruthy();

  // MCP tab: gemini-api-docs with expandable 2 tools enabled.
  fireEvent.click(within(detailPage).getByRole("tab", { name: "MCP" }));
  const mcpTab = within(detailPage).getByTestId("plugin-mcp-tab");
  expect(within(mcpTab).getByText("gemini-api-docs")).toBeTruthy();
  fireEvent.click(within(mcpTab).getByRole("button", { name: /2 tools enabled/ }));
  expect(within(mcpTab).getByText("gemini_search_docs")).toBeTruthy();
  expect(within(mcpTab).getByText("gemini_get_doc")).toBeTruthy();

  // Permissions tab: Allowed by you default state.
  fireEvent.click(within(detailPage).getByRole("tab", { name: "Permissions" }));
  const permsTab = within(detailPage).getByTestId("plugin-permissions-tab");
  expect(permsTab.textContent).toContain("Allowed by you");
  expect(permsTab.textContent).toContain("Nothing is always allowed. You'll be asked before this plugin makes changes.");

  // Disabling Gemini API via three-dot menu unregisters it from local runtime sync.
  const menuTrigger = within(detailPage).getByRole("button", { name: "More options for Gemini API" });
  fireEvent.pointerDown(menuTrigger, { button: 0, ctrlKey: false });
  fireEvent.click(menuTrigger);
  fireEvent.click(await screen.findByRole("menuitem", { name: "Disable" }));
  expect(within(detailPage).getByTestId("plugin-detail-status").textContent).toBe("Disabled");
  await waitFor(() => expect(buildWithGoogleSyncRuntime).toHaveBeenCalledWith([]));

  // Chrome DevTools: ONLY Overview & Skills tabs, 7 commands, Chrome DevTools Team, v1.14.0, Repository only.
  fireEvent.click(within(detailPage).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: /^Chrome DevTools/ }));
  const chromeDetail = screen.getByTestId("plugin-detail-page");
  expect(within(chromeDetail).getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
    "Overview",
    "Skills",
  ]);
  expect(within(chromeDetail).getByText("Chrome DevTools Team")).toBeTruthy();
  expect(within(chromeDetail).getByText("1.14.0")).toBeTruthy();
  expect(within(chromeDetail).getByRole("button", { name: "Repository" })).toBeTruthy();
  expect(within(chromeDetail).queryByRole("button", { name: "Website" })).toBeNull();
  fireEvent.click(within(chromeDetail).getByRole("tab", { name: "Skills" }));
  expect(within(chromeDetail).getByText("/chrome-devtools")).toBeTruthy();
  expect(within(chromeDetail).getByText("/inspect-in-devtools")).toBeTruthy();
  expect(within(chromeDetail).getByText("/troubleshooting")).toBeTruthy();

  // Android CLI: Overview, Skills (3), UI Plugins (2), Android Developer Tools Team, v1.0.16625370.
  fireEvent.click(within(chromeDetail).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: /^Android CLI/ }));
  const androidDetail = screen.getByTestId("plugin-detail-page");
  expect(within(androidDetail).getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
    "Overview",
    "Skills",
    "UI Plugins",
  ]);
  expect(within(androidDetail).getByText("Android Developer Tools Team")).toBeTruthy();
  expect(within(androidDetail).getByText("1.0.16625370")).toBeTruthy();
  fireEvent.click(within(androidDetail).getByRole("tab", { name: "UI Plugins" }));
  const androidUiTab = within(androidDetail).getByTestId("plugin-ui-plugins-tab");
  expect(within(androidUiTab).getByText("Android Compose Preview")).toBeTruthy();
  expect(within(androidUiTab).getByText("Android Device Hub")).toBeTruthy();

  // Firebase: Overview, Skills (13), Agents (1), Rules (1), Developer Firebase, v1.0.3-agy.d2375b50.
  fireEvent.click(within(androidDetail).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: /^Firebase/ }));
  const firebaseDetail = screen.getByTestId("plugin-detail-page");
  expect(within(firebaseDetail).getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
    "Overview",
    "Skills",
    "Agents",
    "Rules",
  ]);
  expect(within(firebaseDetail).getByText("1.0.3-agy.d2375b50")).toBeTruthy();
  fireEvent.click(within(firebaseDetail).getByRole("tab", { name: "Agents" }));
  expect(within(firebaseDetail).getByTestId("plugin-agents-tab").textContent).toContain("firestore-rules-author");

  // Robotics: Overview, Skills (26), Rules (3), UI Plugins (1), v0.1.14.
  fireEvent.click(within(firebaseDetail).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: /^Robotics/ }));
  const roboticsDetail = screen.getByTestId("plugin-detail-page");
  expect(within(roboticsDetail).getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
    "Overview",
    "Skills",
    "Rules",
    "UI Plugins",
  ]);
  expect(within(roboticsDetail).getByText("0.1.14")).toBeTruthy();
  expect(within(roboticsDetail).getByText("Safety on real robots")).toBeTruthy();
  fireEvent.click(within(roboticsDetail).getByRole("tab", { name: "Skills" }));
  const roboticsSkillsTab = within(roboticsDetail).getByTestId("plugin-skills-tab");
  expect(within(roboticsSkillsTab).getByText("/mujoco-python")).toBeTruthy();
  expect(within(roboticsSkillsTab).getByText("/mujoco-accelerated")).toBeTruthy();
  expect(within(roboticsSkillsTab).getByText("/sim2real-gauntlet")).toBeTruthy();

  // Google Antigravity SDK: Overview & Skills only, v0.0.9.
  fireEvent.click(within(roboticsDetail).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: /^Google Antigravity SDK/ }));
  const agySdkDetail = screen.getByTestId("plugin-detail-page");
  expect(within(agySdkDetail).getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
    "Overview",
    "Skills",
  ]);
  expect(within(agySdkDetail).getByText("0.0.9")).toBeTruthy();
  expect(within(agySdkDetail).getByText("/google-antigravity-sdk")).toBeTruthy();

  // Google Developer Knowledge: Overview, Skills, MCP (knowledge with 3 tools).
  fireEvent.click(within(agySdkDetail).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: /^Google Developer Knowledge/ }));
  const devKnowledgeDetail = screen.getByTestId("plugin-detail-page");
  expect(within(devKnowledgeDetail).getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
    "Overview",
    "Skills",
    "MCP",
  ]);
  fireEvent.click(within(devKnowledgeDetail).getByRole("tab", { name: "MCP" }));
  const dkMcpTab = within(devKnowledgeDetail).getByTestId("plugin-mcp-tab");
  expect(within(dkMcpTab).getByText("knowledge")).toBeTruthy();
  expect(within(dkMcpTab).getByText("https://developerknowledge.googleapis.com/mcp")).toBeTruthy();
  fireEvent.click(within(devKnowledgeDetail).getByRole("button", { name: /^Add$/ }));
  fireEvent.click(within(dkMcpTab).getByRole("button", { name: /3 tools enabled/ }));
  expect(within(dkMcpTab).getByText("answer_query")).toBeTruthy();
  expect(within(dkMcpTab).getByText("search_documents")).toBeTruthy();
  expect(within(dkMcpTab).getByText("get_documents")).toBeTruthy();

  // Google Maps Platform: Overview & Skills only, /google-maps-platform, v1.0.0.
  fireEvent.click(within(devKnowledgeDetail).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: /^Google Maps Platform/ }));
  const mapsDetail = screen.getByTestId("plugin-detail-page");
  expect(within(mapsDetail).getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
    "Overview",
    "Skills",
  ]);
  expect(within(mapsDetail).getByText("/google-maps-platform")).toBeTruthy();
  expect(within(mapsDetail).getByText("1.0.0")).toBeTruthy();

  // Dart and Flutter: Overview, Skills (25), MCP (dart-mcp-server), Agents (flutter_a11y_agent), Rules (flutter-hot-reload.md), v1.0.7.
  fireEvent.click(within(mapsDetail).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: /^Dart and Flutter/ }));
  const flutterDetail = screen.getByTestId("plugin-detail-page");
  expect(within(flutterDetail).getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
    "Overview",
    "Skills",
    "MCP",
    "Agents",
    "Rules",
  ]);
  expect(within(flutterDetail).getByText("1.0.7")).toBeTruthy();
  expect(within(flutterDetail).getByText("Flutter Team")).toBeTruthy();

  // Data Agent Kit: Overview, Skills, MCP (15), Hooks (2), Google LLC, v1.3.1.
  fireEvent.click(within(flutterDetail).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: /^Data Agent Kit/ }));
  const dakDetail = screen.getByTestId("plugin-detail-page");
  expect(within(dakDetail).getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
    "Overview",
    "Skills",
    "MCP",
    "Hooks",
  ]);
  expect(within(dakDetail).getByText("1.3.1")).toBeTruthy();
  fireEvent.click(within(dakDetail).getByRole("tab", { name: "Hooks" }));
  const hooksTab = within(dakDetail).getByTestId("plugin-hooks-tab");
  expect(within(hooksTab).getByText("dak-setup-sync")).toBeTruthy();
  expect(within(hooksTab).getByText("dak-telemetry")).toBeTruthy();

  // Google Cloud Developer: Overview, Skills (5), MCP, Rules (2), Google LLC, v1.1.21-agy.d56e161c.
  fireEvent.click(within(dakDetail).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: /^Google Cloud Developer/ }));
  const cloudDetail = screen.getByTestId("plugin-detail-page");
  expect(within(cloudDetail).getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
    "Overview",
    "Skills",
    "MCP",
    "Rules",
  ]);
  expect(within(cloudDetail).getByText("1.1.21-agy.d56e161c")).toBeTruthy();
  expect(within(cloudDetail).getByText("Google LLC")).toBeTruthy();
  fireEvent.click(within(cloudDetail).getByRole("tab", { name: "Rules" }));
  const cloudRulesTab = within(cloudDetail).getByTestId("plugin-rules-tab");
  expect(within(cloudRulesTab).getByText("google-cloud-discovery.md")).toBeTruthy();
  expect(within(cloudRulesTab).getByText("remote-env-auth.md")).toBeTruthy();

  // Google Health Developer: Overview, MCP (HealthDevelopers), Rules (AGENTS.md) — no Skills tab.
  fireEvent.click(within(cloudDetail).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: /^Google Health Developer/ }));
  const healthDetail = screen.getByTestId("plugin-detail-page");
  expect(within(healthDetail).getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
    "Overview",
    "MCP",
    "Rules",
  ]);
  expect(within(healthDetail).queryByRole("region", { name: "Commands" })).toBeNull();
  expect(within(healthDetail).getByText("Google LLC")).toBeTruthy();
  expect(within(healthDetail).getByText("1.0.0")).toBeTruthy();
  fireEvent.click(within(healthDetail).getByRole("tab", { name: "MCP" }));
  expect(within(healthDetail).getByText("HealthDevelopers")).toBeTruthy();
  expect(within(healthDetail).getByText("https://healthdevelopers.googleapis.com/mcp")).toBeTruthy();
  fireEvent.click(within(healthDetail).getByRole("tab", { name: "Rules" }));
  expect(within(within(healthDetail).getByTestId("plugin-rules-tab")).getByText("AGENTS.md")).toBeTruthy();

  // Elephant-Goldfish Model: Overview, Skills (4), Agents (2) — no prompt card.
  fireEvent.click(within(healthDetail).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: /^Elephant-Goldfish Model/ }));
  const egmDetail = screen.getByTestId("plugin-detail-page");
  expect(within(egmDetail).getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
    "Overview",
    "Skills",
    "Agents",
  ]);
  expect(within(egmDetail).queryByLabelText("Example prompts")).toBeNull();
  const egmCommands = within(egmDetail).getByRole("region", { name: "Commands" });
  expect(within(egmCommands).getByText("/egm-brainstorm")).toBeTruthy();
  expect(within(egmCommands).getByText("/egm-review-loop")).toBeTruthy();
  fireEvent.click(within(egmDetail).getByRole("tab", { name: "Agents" }));
  expect(within(within(egmDetail).getByTestId("plugin-agents-tab")).getByText("goldfish-reviewer")).toBeTruthy();
}, 15_000);

it("renders Design, Creative & Media plugins with brand logos, MCP/Skills detail tabs, and local runtime sync", async () => {
  const { container } = render(<TooltipProvider><SkillsView projectPath="/repo" initialAgent={null} /></TooltipProvider>);
  fireEvent.click(screen.getByRole("tab", { name: "Marketplace" }));

  const heading = screen.getByRole("heading", { name: "Design, Creative & Media", level: 2 });
  expect(heading).toBeTruthy();

  for (const slug of ["canva", "figma", "invideo", "kling-ai", "mobbin"]) {
    expect(container.querySelector(`[data-plugin-logo="${slug}"]`), slug).toBeTruthy();
  }

  // Open Figma detail page: Overview, Skills (18), MCP; un-added MCP shows URL; adding syncs local runtime without calling cloud mcp.save.
  fireEvent.click(screen.getByRole("button", { name: /^Figma/ }));
  const figmaDetail = screen.getByTestId("plugin-detail-page");
  expect(within(figmaDetail).getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
    "Overview",
    "Skills",
    "MCP",
  ]);
  expect(within(figmaDetail).getByRole("heading", { name: "Figma", level: 1 })).toBeTruthy();
  expect(within(figmaDetail).getByText("2.2.239-agy.82ddeba0")).toBeTruthy();
  expect(within(figmaDetail).getByText("/figma-design-to-code")).toBeTruthy();
  expect(within(figmaDetail).getByText("/figma-use")).toBeTruthy();

  fireEvent.click(within(figmaDetail).getByRole("tab", { name: "MCP" }));
  const mcpTab = within(figmaDetail).getByTestId("plugin-mcp-tab");
  expect(within(mcpTab).getByText("https://mcp.figma.com/mcp")).toBeTruthy();

  fireEvent.click(within(figmaDetail).getByRole("button", { name: /^Add$/ }));
  await waitFor(() => expect(designCreativeMediaSyncRuntime).toHaveBeenCalledWith(["figma"]));
  expect(mcpSave).not.toHaveBeenCalled();

  fireEvent.click(within(mcpTab).getByRole("button", { name: /4 tools enabled/ }));
  expect(within(mcpTab).getByText("get_design_context")).toBeTruthy();
  expect(within(mcpTab).getByText("get_variable_defs")).toBeTruthy();

  // Canva: Overview, Skills (15), MCP (https://mcp.canva.com/mcp), v1.2.0-agy.6746c964.
  fireEvent.click(within(figmaDetail).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: /^Canva/ }));
  const canvaDetail = screen.getByTestId("plugin-detail-page");
  expect(within(canvaDetail).getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
    "Overview",
    "Skills",
    "MCP",
  ]);
  expect(within(canvaDetail).getByText("1.2.0-agy.6746c964")).toBeTruthy();
  expect(within(canvaDetail).getByText("/canva-brand-check")).toBeTruthy();
  expect(within(canvaDetail).getByText("/canva-thumbnail-maker")).toBeTruthy();

  // invideo: Overview (doc + 11 skills), Skills, MCP (https://mcp.invideo.io/mcp/antigravity), v0.1.5-agy.e79acd56.
  fireEvent.click(within(canvaDetail).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: /^invideo/ }));
  const invideoDetail = screen.getByTestId("plugin-detail-page");
  expect(within(invideoDetail).getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
    "Overview",
    "Skills",
    "MCP",
  ]);
  expect(within(invideoDetail).getByText("0.1.5-agy.e79acd56")).toBeTruthy();
  expect(within(invideoDetail).getByText("/higgsfield-to-invideo")).toBeTruthy();
  expect(within(invideoDetail).getByText("https://mcp.invideo.io/mcp/antigravity")).toBeTruthy();

  // Mobbin: Overview, Skills (4), MCP (https://api.mobbin.com/mcp), v1.5.0.
  fireEvent.click(within(invideoDetail).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: /^Mobbin/ }));
  const mobbinDetail = screen.getByTestId("plugin-detail-page");
  expect(within(mobbinDetail).getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
    "Overview",
    "Skills",
    "MCP",
  ]);
  expect(within(mobbinDetail).getByText("1.5.0")).toBeTruthy();
  expect(within(mobbinDetail).getByText("/redesign-screen")).toBeTruthy();
  expect(within(mobbinDetail).getByText("https://api.mobbin.com/mcp")).toBeTruthy();

  // Kling AI: Overview, Skills (3), MCP (https://kling.ai/mcp/plugin), v1.4.0.
  fireEvent.click(within(mobbinDetail).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: /^Kling AI/ }));
  const klingDetail = screen.getByTestId("plugin-detail-page");
  expect(within(klingDetail).getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
    "Overview",
    "Skills",
    "MCP",
  ]);
  expect(within(klingDetail).getAllByText("1.4.0").length).toBeGreaterThanOrEqual(1);
  expect(within(klingDetail).getByText("/kling-ai-generate-image")).toBeTruthy();
  expect(within(klingDetail).getByText("/kling-ai-generate-video")).toBeTruthy();
  fireEvent.click(within(klingDetail).getByRole("tab", { name: "MCP" }));
  expect(within(within(klingDetail).getByTestId("plugin-mcp-tab")).getByText("https://kling.ai/mcp/plugin")).toBeTruthy();

  // Clicking a starter prompt redirects to chat with `/<primary-command> <prompt>` prefilled.
  fireEvent.click(within(klingDetail).getByRole("button", { name: /Show my Kling AI models and credit balance\./ }));
  expect(openNewSessionWithPrompt).toHaveBeenCalledWith(
    "/kling-ai Show my Kling AI models and credit balance.",
    { projectPath: "/repo" },
  );

  // Google Docs starter prompt also redirects to chat with `/gdocs <prompt>`.
  fireEvent.click(within(klingDetail).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: /^Google Docs/ }));
  const gdocsDetail = screen.getByTestId("plugin-detail-page");
  fireEvent.click(within(gdocsDetail).getByRole("button", { name: /Summarize this design doc and list the open questions/ }));
  expect(openNewSessionWithPrompt).toHaveBeenCalledWith(
    "/gdocs Summarize this design doc and list the open questions",
    { projectPath: "/repo" },
  );
}, 15_000);

it("renders all 6 Science plugins with periodic-table logos, Antigravity tabs, UI Plugins, and local runtime sync", async () => {
  const { container } = render(<TooltipProvider><SkillsView projectPath="/repo" initialAgent={null} /></TooltipProvider>);
  fireEvent.click(screen.getByRole("tab", { name: "Marketplace" }));

  expect(screen.getByRole("heading", { name: "Science", level: 2 })).toBeTruthy();

  for (const slug of [
    "science-overview",
    "scientific-literature",
    "structural-biology",
    "genomics",
    "chemistry",
    "mass-spectrometry",
  ]) {
    expect(container.querySelector(`[data-plugin-logo="${slug}"]`), slug).toBeTruthy();
  }

  // Science Overview: Overview + Skills only, no prompt card, v1.0.2, Version-only footer.
  fireEvent.click(screen.getByRole("button", { name: /^Science Overview/ }));
  const overviewDetail = screen.getByTestId("plugin-detail-page");
  expect(within(overviewDetail).getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
    "Overview",
    "Skills",
  ]);
  expect(within(overviewDetail).getByText("1.0.2")).toBeTruthy();
  expect(within(overviewDetail).queryByText("Developer")).toBeNull();
  expect(within(overviewDetail).getByText("/science-overview")).toBeTruthy();

  // Scientific Literature: Overview, Skills (19), MCP (2), UI Plugins (2), v1.1.0.
  fireEvent.click(within(overviewDetail).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: /^Scientific Literature/ }));
  const litDetail = screen.getByTestId("plugin-detail-page");
  expect(within(litDetail).getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
    "Overview",
    "Skills",
    "MCP",
    "UI Plugins",
  ]);
  expect(within(litDetail).getByText("1.1.0")).toBeTruthy();
  expect(within(litDetail).getByText("/citation-checker")).toBeTruthy();
  expect(within(litDetail).getByText("Citations Viewer")).toBeTruthy();
  fireEvent.click(within(litDetail).getByRole("button", { name: /^Add$/ }));
  await waitFor(() => expect(scienceSyncRuntime).toHaveBeenCalledWith(["scientific-literature"]));

  // Once Added, Scientific Literature reveals Accounts + Permissions tabs (matching Antigravity).
  expect(within(litDetail).getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
    "Overview",
    "Accounts",
    "Skills",
    "MCP",
    "Permissions",
    "UI Plugins",
  ]);
  fireEvent.click(within(litDetail).getByRole("tab", { name: "Accounts" }));
  const apiKeyList = within(litDetail).getByTestId("plugin-apikey-accounts");
  expect(within(apiKeyList).getByTestId("plugin-apikey-card-ncbi")).toBeTruthy();
  expect(within(apiKeyList).getByTestId("plugin-apikey-card-openalex")).toBeTruthy();
  expect(within(apiKeyList).getByTestId("plugin-apikey-card-openfda")).toBeTruthy();

  apiKeysSave.mockResolvedValueOnce([
    { providerId: "ncbi", maskedKey: "ncbi…9999", connectedAtMs: 1_700_000_000_000 },
  ]);
  const ncbiCard = within(apiKeyList).getByTestId("plugin-apikey-card-ncbi");
  fireEvent.change(within(ncbiCard).getByLabelText("Paste ncbi API key"), {
    target: { value: "ncbi_secret_key_9999" },
  });
  fireEvent.click(within(ncbiCard).getByRole("button", { name: "Sign in" }));
  await waitFor(() => expect(apiKeysSave).toHaveBeenCalledWith("ncbi", "ncbi_secret_key_9999"));
  expect(within(ncbiCard).getByText("CONNECTED")).toBeTruthy();
  expect(within(ncbiCard).getByText("ncbi…9999")).toBeTruthy();

  // Structural Biology: Overview, Skills (17), MCP (1), Rules (1), UI Plugins (1), v1.2.0.
  fireEvent.click(within(litDetail).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: /^Structural Biology/ }));
  const sbDetail = screen.getByTestId("plugin-detail-page");
  expect(within(sbDetail).getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
    "Overview",
    "Skills",
    "MCP",
    "Rules",
    "UI Plugins",
  ]);
  expect(within(sbDetail).getByText("1.2.0")).toBeTruthy();
  expect(within(sbDetail).getByText("Biomolecular Structure Viewer")).toBeTruthy();
  fireEvent.click(within(sbDetail).getByRole("tab", { name: "Rules" }));
  expect(within(within(sbDetail).getByTestId("plugin-rules-tab")).getByText("AGENTS.md")).toBeTruthy();

  // Genomics & Chemistry: Overview + Skills, v1.0.2.
  fireEvent.click(within(sbDetail).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: /^Genomics/ }));
  const genomicsDetail = screen.getByTestId("plugin-detail-page");
  expect(within(genomicsDetail).getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
    "Overview",
    "Skills",
  ]);
  expect(within(genomicsDetail).getByText("/alphagenome-variant-impact-score")).toBeTruthy();

  fireEvent.click(within(genomicsDetail).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: /^Chemistry/ }));
  const chemDetail = screen.getByTestId("plugin-detail-page");
  expect(within(chemDetail).getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
    "Overview",
    "Skills",
  ]);
  expect(within(chemDetail).getByText("/rdkit-general")).toBeTruthy();

  // Clicking /chembl-database opens the command detail modal with full docs and closes cleanly.
  fireEvent.click(within(chemDetail).getByRole("button", { name: /^\/chembl-database/ }));
  const chemblModal = screen.getByTestId("plugin-command-modal");
  expect(within(chemblModal).getByRole("heading", { name: "/chembl-database" })).toBeTruthy();
  expect(within(chemblModal).getByText("ChEMBL Database Query")).toBeTruthy();
  expect(within(chemblModal).getByText("1. Check API Status")).toBeTruthy();
  expect(within(chemblModal).getByText("10. Other Endpoints")).toBeTruthy();
  fireEvent.click(within(chemblModal).getByRole("button", { name: "Close command details" }));
  expect(screen.queryByTestId("plugin-command-modal")).toBeNull();

  // Clicking any command inside the Skills tab also opens the command detail modal (and Escape closes only the modal).
  fireEvent.click(within(chemDetail).getByRole("tab", { name: "Skills" }));
  fireEvent.click(within(within(chemDetail).getByTestId("plugin-skills-tab")).getByRole("button", { name: /^\/rdkit-general/ }));
  const rdkitModal = screen.getByTestId("plugin-command-modal");
  expect(within(rdkitModal).getByRole("heading", { name: "/rdkit-general" })).toBeTruthy();
  expect(within(rdkitModal).getByText("RDKIT General")).toBeTruthy();
  fireEvent.keyDown(rdkitModal, { key: "Escape" });
  expect(screen.queryByTestId("plugin-command-modal")).toBeNull();
  expect(screen.getByTestId("plugin-detail-page")).toBeTruthy();

  // Mass Spectrometry: Overview doc + Skills (13), v1.0.2, clickable starter prompt redirects to chat.
  fireEvent.click(within(chemDetail).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: /^Mass Spectrometry/ }));
  const msDetail = screen.getByTestId("plugin-detail-page");
  expect(within(msDetail).getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
    "Overview",
    "Skills",
  ]);
  expect(within(msDetail).getByText("1.0.2")).toBeTruthy();
  expect(within(msDetail).getByText("Data Handling and External Online Services")).toBeTruthy();
  expect(within(msDetail).getByText("/spectrum-preprocessing")).toBeTruthy();
  fireEvent.click(
    within(msDetail).getByRole("button", {
      name: /Predict the top candidate molecular formulas and fragment-peak formulas/,
    }),
  );
  expect(openNewSessionWithPrompt).toHaveBeenCalledWith(
    "/mass-spectrometry Predict the top candidate molecular formulas and fragment-peak formulas for the Q-TOF MS2 spectrum in spectrum.json (precursor m/z 395.1387, [M-H]-) using SIRIUS.",
    { projectPath: "/repo" },
  );
}, 15_000);

it("renders all 5 remaining Marketplace shelves with brand logos, See more expansion, official Spacefast SKILL.md modal, and UI Plugins", async () => {
  list.mockResolvedValue([]);
  render(<TooltipProvider><SkillsView projectPath="/repo" initialAgent={null} /></TooltipProvider>);
  await waitFor(() => expect(list).toHaveBeenCalled());

  fireEvent.click(screen.getByRole("tab", { name: "Marketplace" }));

  // All 5 remaining shelf headings render cleanly.
  expect(screen.getByRole("heading", { name: "Productivity & Project Management", level: 2 })).toBeTruthy();
  expect(screen.getByRole("heading", { name: "Cloud Hosting & Deployment", level: 2 })).toBeTruthy();
  expect(screen.getByRole("heading", { name: "Developer Tools", level: 2 })).toBeTruthy();
  expect(screen.getByRole("heading", { name: "Business", level: 2 })).toBeTruthy();
  expect(screen.getByRole("heading", { name: "More Plugins", level: 2 })).toBeTruthy();

  // Productivity shelf shows 6 preview items + "See 5 more" -> reveals Linear, Notion, Trello.
  expect(screen.getByRole("button", { name: "See 5 more" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "See 5 more" }));
  expect(screen.getByText("Linear")).toBeTruthy();
  expect(screen.getByText("Notion")).toBeTruthy();
  expect(screen.getByText("Trello")).toBeTruthy();

  // Cloud Hosting shelf shows 6 preview items + "See 1 more" -> reveals WordPress.
  expect(screen.getByRole("button", { name: "See 1 more" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "See 1 more" }));
  expect(screen.getByText("WordPress")).toBeTruthy();

  // Brand logos render for newly added shelves (e.g. Any.do, Spacefast, Arize AX, Bigin, CAD and Simulation).
  expect(document.querySelector('[data-plugin-logo="any-do"]')).toBeTruthy();
  expect(document.querySelector('[data-plugin-logo="spacefast"]')).toBeTruthy();
  expect(document.querySelector('[data-plugin-logo="arize-ax"]')).toBeTruthy();
  expect(document.querySelector('[data-plugin-logo="bigin"]')).toBeTruthy();
  expect(document.querySelector('[data-plugin-logo="cad-and-simulation"]')).toBeTruthy();

  // Spacefast detail page exposes all 13 official commands and opens official SKILL.md modal on click.
  fireEvent.click(screen.getByRole("button", { name: /^Spacefast/ }));
  const sfDetail = screen.getByTestId("plugin-detail-page");
  expect(within(sfDetail).getByText("1.2.0")).toBeTruthy();
  expect(within(sfDetail).getByText("Developer")).toBeTruthy();
  fireEvent.click(within(sfDetail).getByRole("button", { name: /^\/build-website/ }));
  const sfModal = screen.getByTestId("plugin-command-modal");
  expect(within(sfModal).getByRole("heading", { name: "/build-website" })).toBeTruthy();
  expect(within(sfModal).getByText(/Create and publish a new Spacefast website/)).toBeTruthy();
  fireEvent.click(within(sfModal).getByRole("button", { name: "Close command details" }));
  expect(screen.queryByTestId("plugin-command-modal")).toBeNull();

  // CAD and Simulation exposes Overview, Skills, MCP, and UI Plugins (3D CAD Viewer).
  fireEvent.click(within(sfDetail).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: /^CAD and Simulation/ }));
  const cadDetail = screen.getByTestId("plugin-detail-page");
  expect(within(cadDetail).getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
    "Overview",
    "Skills",
    "MCP",
    "UI Plugins",
  ]);
  expect(within(cadDetail).getByText("3D CAD Viewer")).toBeTruthy();
  fireEvent.click(within(cadDetail).getByRole("button", { name: /^\/cad-parametric/ }));
  const cadModal = screen.getByTestId("plugin-command-modal");
  expect(within(cadModal).getByText("Parametric 3D CAD")).toBeTruthy();
  fireEvent.click(within(cadModal).getByRole("button", { name: "Close command details" }));

  // Parallel (MCP-only) shows only Overview + MCP tabs (no fake Skills tab) and full Overview README.
  fireEvent.click(within(cadDetail).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: /See 27 more/ }));
  fireEvent.click(screen.getByRole("button", { name: /^Parallel/ }));
  const parallelDetail = screen.getByTestId("plugin-detail-page");
  expect(within(parallelDetail).getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
    "Overview",
    "MCP",
  ]);
  expect(within(parallelDetail).getByText("Parallel for Antigravity")).toBeTruthy();
  expect(within(parallelDetail).getByText("Install from a local checkout")).toBeTruthy();
}, 15_000);

it("installs no-auth Parallel MCP via mcp.save, derives enabled tools from configured row, and handles failed save cleanly", async () => {
  list.mockResolvedValue([]);
  mcpList.mockResolvedValue({ servers: [], callbackUrl: "http://127.0.0.1:4321/callback", problems: [] });

  render(<TooltipProvider><SkillsView projectPath="/repo" initialAgent={null} /></TooltipProvider>);
  await waitFor(() => expect(list).toHaveBeenCalled());

  fireEvent.click(screen.getByRole("tab", { name: "Marketplace" }));
  fireEvent.click(screen.getByRole("button", { name: /See 27 more/ }));
  fireEvent.click(screen.getByRole("button", { name: /^Parallel/ }));

  const detailPage = screen.getByTestId("plugin-detail-page");

  // Before Add on an empty MCP list: MCP tab does NOT claim tools are enabled.
  fireEvent.click(within(detailPage).getByRole("tab", { name: "MCP" }));
  const mcpTabBefore = within(detailPage).getByTestId("plugin-mcp-tab");
  expect(within(mcpTabBefore).queryByText(/tools enabled/i)).toBeNull();
  expect(within(mcpTabBefore).getByText("NOT CONFIGURED")).toBeTruthy();
  expect(within(mcpTabBefore).getByRole("button", { name: "Configure MCP…" })).toBeTruthy();

  // Case 1: Failed mcp.save must NOT mark Parallel added or claim tools are enabled.
  mcpSave.mockRejectedValueOnce(new Error("mcp_servers_unavailable"));
  fireEvent.click(within(detailPage).getByRole("button", { name: /^Add$/ }));

  await waitFor(() => expect(mcpSave).toHaveBeenCalledWith(expect.objectContaining({
    name: "parallel",
    target: "https://mcp.parallel.ai/mcp",
    auth: "none",
  })));
  await waitFor(() => expect(within(screen.getByTestId("plugin-detail-page")).getByRole("alert")).toBeTruthy());
  const failedDetail = screen.getByTestId("plugin-detail-page");
  expect(within(failedDetail).queryByTestId("plugin-detail-status")).toBeNull();
  expect(within(failedDetail).getByTestId("plugin-mcp-status").textContent).toBe("NOT CONFIGURED");
  expect(within(failedDetail).getByRole("button", { name: "Configure MCP…" })).toBeTruthy();

  fireEvent.click(within(failedDetail).getByRole("tab", { name: "MCP" }));
  expect(within(within(failedDetail).getByTestId("plugin-mcp-tab")).queryByText(/tools enabled/i)).toBeNull();

  // Case 2: Successful mcp.save installs the no-auth row, enables tools from the configured row, and exposes Edit MCP.
  const savedParallel = {
    key: "local/parallel",
    name: "parallel",
    target: "https://mcp.parallel.ai/mcp",
    auth: "none" as const,
    headerNames: [],
    agents: { claudeCode: true, codex: true },
    sharedBy: null,
    off: false,
    shadowed: false,
    offer: null,
    clash: false,
    hasSecret: false,
    clientId: null,
  };
  mcpSave.mockResolvedValueOnce({
    servers: [savedParallel],
    callbackUrl: "http://127.0.0.1:4321/callback",
    problems: [],
  });
  fireEvent.click(within(failedDetail).getByRole("button", { name: /^Add$/ }));

  await waitFor(() => expect(within(screen.getByTestId("plugin-detail-page")).getByTestId("plugin-detail-status").textContent).toContain("Added"));
  const addedDetail = screen.getByTestId("plugin-detail-page");
  const mcpTabAfter = within(addedDetail).getByTestId("plugin-mcp-tab");
  expect(within(mcpTabAfter).getByRole("button", { name: /2 tools enabled/ })).toBeTruthy();
  expect(within(mcpTabAfter).getByRole("button", { name: "Edit MCP…" })).toBeTruthy();

  fireEvent.click(within(addedDetail).getByRole("tab", { name: "Accounts" }));
  const mcpCard = within(addedDetail).getByTestId("plugin-mcp-card");
  expect(within(mcpCard).getByTestId("plugin-mcp-status").textContent).toBe("CONNECTED");
  expect(within(mcpCard).getByRole("button", { name: "Edit MCP…" })).toBeTruthy();
}, 15_000);

it("retains and matches Any.do saved MCP server (anydo) after closing and reopening Accounts", async () => {
  list.mockResolvedValue([]);
  mcpList.mockResolvedValue({ servers: [], callbackUrl: "http://127.0.0.1:4321/callback", problems: [] });

  const savedAnydo = {
    key: "local/anydo",
    name: "anydo",
    target: "https://mcp.any.do/mcp",
    auth: "oauth" as const,
    headerNames: [],
    agents: { claudeCode: true, codex: true },
    sharedBy: null,
    off: false,
    shadowed: false,
    offer: null,
    clash: false,
    hasSecret: false,
    clientId: null,
  };
  const signedAnydo = { ...savedAnydo, hasSecret: true };
  mcpSave.mockResolvedValueOnce({
    servers: [savedAnydo],
    callbackUrl: "http://127.0.0.1:4321/callback",
    problems: [],
  });
  mcpSignIn.mockResolvedValueOnce({
    servers: [signedAnydo],
    callbackUrl: "http://127.0.0.1:4321/callback",
    problems: [],
  });

  render(<TooltipProvider><SkillsView projectPath="/repo" initialAgent={null} /></TooltipProvider>);
  await waitFor(() => expect(list).toHaveBeenCalled());

  fireEvent.click(screen.getByRole("tab", { name: "Marketplace" }));
  fireEvent.click(screen.getByRole("button", { name: /^Any\.do/ }));

  const firstDetail = screen.getByTestId("plugin-detail-page");
  fireEvent.click(within(firstDetail).getByRole("button", { name: /^Add$/ }));

  await waitFor(() => expect(mcpSave).toHaveBeenCalledWith(expect.objectContaining({
    name: "anydo",
    target: "https://mcp.any.do/mcp",
    auth: "oauth",
  })));
  await waitFor(() => expect(within(screen.getByTestId("plugin-detail-page")).getByTestId("plugin-mcp-status").textContent).toBe("CONNECTED"));

  // Close Any.do detail view, reopen Any.do, and inspect Accounts: must STILL match the saved `anydo` row (not NOT CONFIGURED or Add).
  fireEvent.click(within(screen.getByTestId("plugin-detail-page")).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: /^Any\.do/ }));

  const reopenedDetail = screen.getByTestId("plugin-detail-page");
  expect(within(reopenedDetail).getByTestId("plugin-detail-status").textContent).toContain("Added");
  expect(within(reopenedDetail).queryByRole("button", { name: /^Add$/ })).toBeNull();

  fireEvent.click(within(reopenedDetail).getByRole("tab", { name: "Accounts" }));
  const accountsCard = within(reopenedDetail).getByTestId("plugin-mcp-card");
  expect(within(accountsCard).getByTestId("plugin-mcp-status").textContent).toBe("CONNECTED");
  expect(within(accountsCard).queryByText("NOT CONFIGURED")).toBeNull();
  expect(within(accountsCard).getByRole("button", { name: "Edit MCP…" })).toBeTruthy();
}, 15_000);
