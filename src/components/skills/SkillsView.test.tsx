import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SkillsView } from "./SkillsView";
import type { DiscoveredSkill } from "@/types/skills";
import type { McpListing } from "@/lib/mcpServers";
import type { GoogleOAuthConfig, GooglePluginAccount } from "@/lib/googlePluginAuth";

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
const revealItemInDir = vi.hoisted(() => vi.fn(async () => {}));
const openUrl = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir, openUrl }));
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

/* Non-Google-Workspace catalog shelves are commented out for this release; re-enable alongside pluginCatalog.ts.
it("renders the full Gemini API detail experience across Overview, Accounts, Skills, MCP, and Permissions tabs", async () => {
  render(<TooltipProvider><SkillsView projectPath="/repo" initialAgent={null} /></TooltipProvider>);
  fireEvent.click(screen.getByRole("tab", { name: "Marketplace" }));
  fireEvent.click(screen.getByRole("button", { name: /^Gemini API/ }));

  const detailPage = screen.getByTestId("plugin-detail-page");
  expect(within(detailPage).getByRole("heading", { name: "Gemini API", level: 1 })).toBeTruthy();
  expect(within(within(detailPage).getByRole("navigation", { name: "Breadcrumb" })).getByText("gemini-api")).toBeTruthy();

  // Overview: What's included skills table, MCP server, prerequisites, resources, 5 commands, multi-segment context usage, footer.
  expect(within(detailPage).getByTestId("plugin-overview-doc")).toBeTruthy();
  expect(within(detailPage).getByText("gemini-api-dev")).toBeTruthy();
  expect(within(detailPage).getByText("genie-4-live-world")).toBeTruthy();
  expect(within(detailPage).getByText("1,897 / 20,000 tokens (9.5%)")).toBeTruthy();
  expect(within(detailPage).getByText("Google")).toBeTruthy();
  expect(within(detailPage).getByText("2.9.0")).toBeTruthy();
  expect(within(detailPage).getByRole("button", { name: "Website" })).toBeTruthy();
  expect(within(detailPage).getByRole("button", { name: "Repository" })).toBeTruthy();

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
});
*/
