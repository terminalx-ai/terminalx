import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { dismissError, getErrorToasts } from "@/lib/errorToasts";
import { addMarketplacePlugin, removeMarketplacePlugin } from "@/lib/marketplacePlugins";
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

it("says once why the agents did not get the plugins, until it works", async () => {
  const reason = "~/.claude.json has a mistake in it, so it was left as it is.";
  buildWithGoogleSyncRuntime.mockRejectedValue(reason);
  designCreativeMediaSyncRuntime.mockRejectedValue(reason);
  const show = () => render(<TooltipProvider><SkillsView projectPath="/repo" initialAgent={null} /></TooltipProvider>);
  show();
  discover();
  fireEvent.click(screen.getByRole("button", { name: "Add Gemini API" }));
  await waitFor(() => expect(getErrorToasts()).toMatchObject([{ title: "Couldn’t update the plugins", cause: reason, count: 1 }]));

  // A second shelf with the same reason, and another visit, add nothing; nor does a visit after it was closed.
  act(() => addMarketplacePlugin("figma"));
  await waitFor(() => expect(designCreativeMediaSyncRuntime).toHaveBeenCalledWith(["figma"]));
  await act(async () => {});
  expect(getErrorToasts()).toMatchObject([{ count: 1 }]);
  act(() => dismissError(getErrorToasts()[0].id));
  cleanup();
  show();
  await waitFor(() => expect(buildWithGoogleSyncRuntime).toHaveBeenCalledTimes(2));
  await act(async () => {});
  expect(getErrorToasts()).toEqual([]);

  // Another reason is said, and goes by itself once every shelf is written.
  cleanup();
  buildWithGoogleSyncRuntime.mockRejectedValue("~/.codex/config.toml has a mistake in it.");
  show();
  await waitFor(() => expect(getErrorToasts()).toMatchObject([{ cause: "~/.codex/config.toml has a mistake in it." }]));
  cleanup();
  buildWithGoogleSyncRuntime.mockResolvedValue(undefined);
  designCreativeMediaSyncRuntime.mockResolvedValue(undefined);
  show();
  await waitFor(() => expect(getErrorToasts()).toEqual([]));
  act(() => { removeMarketplacePlugin("gemini-api"); removeMarketplacePlugin("figma"); });
});

it("says once that a server of the person's own was kept", async () => {
  const note = "~/.claude.json already has a server named “figma” that this plugin did not add, so yours was kept. Claude Code uses yours, not the plugin’s.";
  designCreativeMediaSyncRuntime.mockResolvedValue([note] as never);
  addMarketplacePlugin("figma");
  const show = () => render(<TooltipProvider><SkillsView projectPath="/repo" initialAgent={null} /></TooltipProvider>);
  show();
  await waitFor(() => expect(getErrorToasts()).toMatchObject([{ title: "Your own server was kept", action: note.slice(0, -1), tone: "warning", count: 1 }]));
  act(() => dismissError(getErrorToasts()[0].id));
  cleanup();
  show();
  await waitFor(() => expect(designCreativeMediaSyncRuntime).toHaveBeenCalledTimes(2));
  await act(async () => {});
  expect(getErrorToasts()).toEqual([]);
  designCreativeMediaSyncRuntime.mockResolvedValue([] as never);
  act(() => removeMarketplacePlugin("figma"));
});

it("takes a plugin's files away on the next visit when that failed before", async () => {
  addMarketplacePlugin("gemini-api");
  const show = () => render(<TooltipProvider><SkillsView projectPath="/repo" initialAgent={null} /></TooltipProvider>);
  show();
  await waitFor(() => expect(buildWithGoogleSyncRuntime).toHaveBeenCalledWith(["gemini-api"]));
  buildWithGoogleSyncRuntime.mockRejectedValue("~/.claude.json can't be read.");
  act(() => removeMarketplacePlugin("gemini-api"));
  await waitFor(() => expect(getErrorToasts()).toHaveLength(1));
  cleanup();
  buildWithGoogleSyncRuntime.mockReset().mockResolvedValue(undefined);
  show();
  await waitFor(() => expect(buildWithGoogleSyncRuntime).toHaveBeenCalledWith([]));
  await waitFor(() => expect(getErrorToasts()).toEqual([]));
});

/** The other view: what could be added. */
const discover = () => fireEvent.click(screen.getByRole("radio", { name: "Discover" }));
const inPlugin = () => screen.getByTestId("plugin-detail-page");
/** What a plugin's page lists of what the plugin brings, in its order. */
const BROUGHT = ["Account", "Keys", "Skills", "Tools", "Agents", "Rules", "Hooks", "Panels"];
const brings = (page: HTMLElement) => within(page).getAllByRole("heading", { level: 2 }).map((heading) => heading.firstChild!.textContent!).filter((title) => BROUGHT.includes(title));
/** Presses every "Show … more" of a page. */
const showAll = (page: HTMLElement) => within(page).queryAllByRole("button", { name: /^Show \d+ more/ }).forEach((button) => fireEvent.click(button));
const menuOf = async (title: string, item: string) => {
  fireEvent.keyDown(screen.getByRole("button", { name: `More options for ${title}` }), { key: "ArrowDown" });
  fireEvent.click(await screen.findByRole("menuitem", { name: item }));
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
};

it("says what there could be when nothing is added, and leads to it", async () => {
  render(<TooltipProvider><SkillsView projectPath="/repo" initialAgent={null} /></TooltipProvider>);
  expect(await screen.findByText("Nothing added for repo yet")).toBeTruthy();
  expect(list).toHaveBeenCalledWith("/repo", false);
  fireEvent.click(screen.getByRole("button", { name: "See what there is" }));
  expect(screen.getByTestId("plugins-discover")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Add Google Docs" })).toBeTruthy();

  fireEvent.keyDown(screen.getByRole("button", { name: "More for plugins" }), { key: "ArrowDown" });
  fireEvent.click(await screen.findByRole("menuitem", { name: "Look again for skills" }));
  await waitFor(() => expect(list).toHaveBeenCalledWith("/repo", true));
});

const skill = (name: string, over: Partial<DiscoveredSkill> = {}): DiscoveredSkill => ({
  name,
  description: `What ${name} does.`,
  source: "personal",
  sourceLabel: "personal",
  agents: ["claude"],
  roots: ["/repo/.claude/skills"],
  dirPath: `/repo/.claude/skills/${name}`,
  skillFilePath: `/repo/.claude/skills/${name}/SKILL.md`,
  updatedAt: "2026-01-01T00:00:00Z",
  hasExecutables: false,
  ...over,
});

it("lists what is in use by kind and opens a skill on a page of its own", async () => {
  list.mockResolvedValue([
    skill("swarm-helper", { source: "plugin", sourceLabel: "built-in" }),
    // A place this version does not know is said in its own words.
    skill("design-audit", { source: "project" as DiscoveredSkill["source"], sourceLabel: "project", agents: ["claude", "codex"] }),
  ]);
  render(<TooltipProvider><SkillsView projectPath="/repo" initialAgent={null} /></TooltipProvider>);
  await screen.findByText("2 skills in use here.");
  expect(within(screen.getByRole("list", { name: "Plugins" })).getByRole("button", { name: "swarm-helper" })).toBeTruthy();
  const skills = within(screen.getByRole("list", { name: "Skills" }));
  expect(skills.getByTestId("skill-source").textContent).toBe("Project");

  fireEvent.click(skills.getByRole("button", { name: "design-audit" }));
  await waitFor(() => expect(detail).toHaveBeenCalledWith("/repo/.claude/skills/design-audit"));
  const page = within(screen.getByTestId("skill-page"));
  expect(page.getByRole("heading", { name: "design-audit", level: 1 })).toBeTruthy();
  expect(await page.findByText("Detailed guidance.")).toBeTruthy();
  fireEvent.keyDown(window, { key: "Escape" });
  expect(await screen.findByRole("list", { name: "Skills" })).toBeTruthy();
});

it("searches both views at once: '/' starts it, no match here leads to the matches there, Escape clears it", async () => {
  list.mockResolvedValue([skill("design-audit")]);
  render(<TooltipProvider><SkillsView projectPath="/repo" initialAgent={null} /></TooltipProvider>);
  await screen.findByRole("button", { name: "design-audit" });
  const search = screen.getByRole("searchbox", { name: "Search plugins" }) as HTMLInputElement;
  fireEvent.keyDown(window, { key: "/" });
  expect(document.activeElement).toBe(search);

  fireEvent.change(search, { target: { value: "google sheets" } });
  expect(screen.getByText("Nothing in use here matches.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /^Show matches in Discover/ }));
  expect(screen.getByRole("button", { name: "Add Google Sheets" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Add Figma" })).toBeNull();

  fireEvent.keyDown(search, { key: "Escape" });
  expect(search.value).toBe("");
  fireEvent.click(screen.getByRole("radio", { name: "In use here" }));
  expect(screen.getByRole("button", { name: "design-audit" })).toBeTruthy();
});

it("narrows the skills by the agent that reads them and by where they are from", async () => {
  list.mockResolvedValue([skill("for-claude"), skill("for-both", { agents: ["claude", "codex"], source: "repo", sourceLabel: "repo" })]);
  render(<TooltipProvider><SkillsView projectPath="/repo" initialAgent={null} /></TooltipProvider>);
  await screen.findByRole("button", { name: "for-claude" });
  const filter = async (option: string) => {
    fireEvent.keyDown(screen.getByRole("button", { name: "Filter" }), { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: option }));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  };
  await filter("Codex");
  expect(screen.queryByRole("button", { name: "for-claude" })).toBeNull();
  expect(screen.getByRole("button", { name: "for-both" })).toBeTruthy();
  await filter("Yours");
  expect(screen.getByText("Nothing in use here matches.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Remove filter: Codex" }));
  expect(screen.getByRole("button", { name: "for-claude" })).toBeTruthy();
});

it("confirms an added plugin where its Add button was, and says when it still needs a sign-in", async () => {
  render(<TooltipProvider><SkillsView projectPath="/repo" initialAgent={null} /></TooltipProvider>);
  await waitFor(() => expect(list).toHaveBeenCalled());
  discover();
  fireEvent.click(screen.getByRole("button", { name: "Add Figma" }));
  const figma = screen.getByRole("button", { name: "Figma" }).closest("li")!;
  expect(within(figma).getByText("In use")).toBeTruthy();
  expect(within(figma).queryByRole("button", { name: "Add Figma" })).toBeNull();
  await menuOf("Figma", "Remove");
  expect(screen.getByRole("button", { name: "Add Figma" })).toBeTruthy();
});

it("extracts project basename cleanly from Windows backslash paths in empty state", async () => {
  list.mockResolvedValue([]);
  render(<TooltipProvider><SkillsView projectPath="C:\\Users\\Dev\\sample-app" initialAgent={null} /></TooltipProvider>);
  expect(await screen.findByText("Nothing added for sample-app yet")).toBeTruthy();
});

it("adds a Google plugin with one press, signs in through the browser, and turns it off and out again", async () => {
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
    email: "ada.home@example.com",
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
  discover();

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

  // Once the browser is done, the account stands connected under its address.
  await waitFor(() => expect(within(detailPage).getByTestId("plugin-auth-status").textContent).toBe("Connected"));
  expect(within(detailPage).getByTestId("plugin-auth-card").textContent).toContain("gdocs (CLI)");
  expect(within(detailPage).getByTestId("plugin-auth-card").textContent).toContain("docs.googleapis.com");
  expect(within(detailPage).getByTestId("plugin-account-row").textContent).toContain("ada.home@example.com");

  // Add account triggers loopback Google OAuth again to attach a second Google account.
  fireEvent.click(within(detailPage).getByRole("button", { name: "Add account" }));
  await waitFor(() => expect(within(detailPage).getAllByTestId("plugin-account-row")).toHaveLength(2));

  // Add label persists through Keychain command; Sign out removes the account.
  fireEvent.click(within(detailPage).getAllByRole("button", { name: "Add label" })[0]);
  fireEvent.change(within(detailPage).getByLabelText("Label for ada.home@example.com"), { target: { value: "personal" } });
  fireEvent.click(within(detailPage).getByRole("button", { name: "Save" }));
  await waitFor(() => expect(googleSetLabel).toHaveBeenCalledWith("ada.home@example.com", "personal"));
  fireEvent.click(within(detailPage).getAllByRole("button", { name: "Sign out" })[0]);
  await waitFor(() => expect(googleSignOut).toHaveBeenCalledWith("ada.home@example.com"));

  expect(within(detailPage).getByTestId("plugin-overview-doc")).toBeTruthy();
  expect(within(detailPage).getByRole("button", { name: "/gdocs" })).toBeTruthy();
  expect(within(detailPage).getByText("0.0.10")).toBeTruthy();
  fireEvent.click(within(detailPage).getByRole("button", { name: "google-workspace" }));
  const tools = within(within(detailPage).getByTestId("plugin-mcp"));
  for (const tool of ["gdocs_get", "gdocs_create", "gdocs_append"]) expect(tools.getByText(tool), tool).toBeTruthy();

  await menuOf("Google Docs", "Turn off");
  expect(within(detailPage).getByTestId("plugin-detail-status").textContent).toBe("Off");
  await waitFor(() => expect(googleSyncRuntime).toHaveBeenCalledWith([]));
  await menuOf("Google Docs", "Turn on");
  expect(within(detailPage).getByTestId("plugin-detail-status").textContent).toBe("In use");
  await menuOf("Google Docs", "Remove");
  expect(within(detailPage).getByRole("button", { name: "Add" })).toBeTruthy();

  // The account stays connected, so the next Google plugin is added in place, without a second sign-in.
  fireEvent.click(within(detailPage).getByRole("button", { name: "Plugins" }));
  expect(screen.getByTestId("plugins-discover")).toBeTruthy();
  googleSignIn.mockClear();
  fireEvent.click(screen.getByRole("button", { name: "Add Google Sheets" }));
  expect(googleSignIn).not.toHaveBeenCalled();
  expect(within(screen.getByRole("button", { name: "Google Sheets" }).closest("li")!).getByText("In use")).toBeTruthy();

  // Signed in is not the same as added.
  fireEvent.click(screen.getByRole("button", { name: "Google Slides" }));
  const slides = inPlugin();
  expect(within(slides).getByTestId("plugin-auth-status").textContent).toBe("Signed in, plugin not added");
  fireEvent.click(within(slides).getByRole("button", { name: "Add Google Slides" }));
  expect(within(slides).getByTestId("plugin-detail-status").textContent).toBe("In use");
  expect(within(slides).getByTestId("plugin-auth-status").textContent).toBe("Connected");
});

it("renders all 15 Build with Google plugins, dynamic Antigravity tabs, Developer footer, and local runtime sync", async () => {
  const { container } = render(<TooltipProvider><SkillsView projectPath="/repo" initialAgent={null} /></TooltipProvider>);
  discover();

  // A long shelf shows its first few, and the rest on request.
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
    expect(container.querySelector(`[data-plugin-logo="${logoName}"]`), `expected ${logoName} folded at first`).toBeNull();
  }

  fireEvent.click(screen.getByRole("button", { name: "Show 9 more in Build with Google" }));
  for (const logoName of foldedBuildWithGoogle) {
    expect(container.querySelector(`[data-plugin-logo="${logoName}"]`), `missing expanded logo for ${logoName}`).toBeTruthy();
  }

  // Open Gemini API detail view: all 5 tabs + Developer Google + Version 2.9.0 + Links.
  fireEvent.click(screen.getByRole("button", { name: "Gemini API" }));
  const detailPage = screen.getByTestId("plugin-detail-page");
  expect(within(detailPage).getByRole("heading", { name: "Gemini API", level: 1 })).toBeTruthy();
  expect(brings(detailPage)).toEqual(["Skills", "Tools"]);
  showAll(detailPage);

  // Overview: What's included skills table, MCP server, prerequisites, resources, 5 commands, multi-segment context usage, Developer + Version + Links footer.
  expect(within(detailPage).getByTestId("plugin-overview-doc")).toBeTruthy();
  expect(within(detailPage).getByText("1,897 tokens, 9.5% of the 20,000 for plugins")).toBeTruthy();
  expect(within(detailPage).getByText("Developer")).toBeTruthy();
  expect(within(detailPage).getByText("Google")).toBeTruthy();
  expect(within(detailPage).getByText("2.9.0")).toBeTruthy();
  expect(within(detailPage).getByRole("button", { name: "Website" })).toBeTruthy();
  expect(within(detailPage).getByRole("button", { name: "Repository" })).toBeTruthy();

  // Clicking + Add syncs Build with Google skills & MCP locally without invoking cloud mcp.save.
  fireEvent.click(within(detailPage).getByRole("button", { name: "Add" }));
  expect(within(detailPage).getByTestId("plugin-detail-status").textContent).toBe("In use");
  await waitFor(() => expect(buildWithGoogleSyncRuntime).toHaveBeenCalledWith(["gemini-api"]));
  expect(mcpSave).not.toHaveBeenCalled();

  expect(within(detailPage).getByTestId("plugin-no-signin").textContent).toBe("Not needed");
  expect(within(detailPage).getByText("It asks you before it changes anything")).toBeTruthy();

  const skillsTab = within(detailPage).getByTestId("plugin-skills");
  expect(within(skillsTab).getByText("/gemini-api-cli")).toBeTruthy();
  expect(within(skillsTab).getByText("/gemini-api-dev")).toBeTruthy();
  expect(within(skillsTab).getByText("/gemini-live-api-dev")).toBeTruthy();
  expect(within(skillsTab).getByText("/gemini-omni-flash-api")).toBeTruthy();
  expect(within(skillsTab).getByText("/genie-4-live-world")).toBeTruthy();

  const mcpTab = within(detailPage).getByTestId("plugin-mcp");
  expect(within(mcpTab).getByText("gemini-api-docs")).toBeTruthy();
  expect(within(mcpTab).getByText(/^2 tools · /)).toBeTruthy();
  fireEvent.click(within(mcpTab).getByRole("button", { name: "gemini-api-docs" }));
  expect(within(mcpTab).getByText("gemini_search_docs")).toBeTruthy();
  expect(within(mcpTab).getByText("gemini_get_doc")).toBeTruthy();

  // Off, it is taken out of what the agents on this computer read.
  await menuOf("Gemini API", "Turn off");
  expect(within(detailPage).getByTestId("plugin-detail-status").textContent).toBe("Off");
  await waitFor(() => expect(buildWithGoogleSyncRuntime).toHaveBeenCalledWith([]));

  // Chrome DevTools: ONLY Overview & Skills tabs, 7 commands, Chrome DevTools Team, v1.14.0, Repository only.
  fireEvent.click(within(detailPage).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: "Chrome DevTools" }));
  const chromeDetail = screen.getByTestId("plugin-detail-page");
  expect(brings(chromeDetail)).toEqual(["Skills"]);
  showAll(chromeDetail);
  expect(within(chromeDetail).getByText("Chrome DevTools Team")).toBeTruthy();
  expect(within(chromeDetail).getByText("1.14.0")).toBeTruthy();
  expect(within(chromeDetail).getByRole("button", { name: "Repository" })).toBeTruthy();
  expect(within(chromeDetail).queryByRole("button", { name: "Website" })).toBeNull();
  expect(within(chromeDetail).getByText("/chrome-devtools")).toBeTruthy();
  expect(within(chromeDetail).getByText("/inspect-in-devtools")).toBeTruthy();
  expect(within(chromeDetail).getByText("/troubleshooting")).toBeTruthy();

  // Android CLI: Overview, Skills (3), UI Plugins (2), Android Developer Tools Team, v1.0.16625370.
  fireEvent.click(within(chromeDetail).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: "Android CLI" }));
  const androidDetail = screen.getByTestId("plugin-detail-page");
  expect(brings(androidDetail)).toEqual(["Skills", "Panels"]);
  showAll(androidDetail);
  expect(within(androidDetail).getByText("Android Developer Tools Team")).toBeTruthy();
  expect(within(androidDetail).getByText("1.0.16625370")).toBeTruthy();
  const androidUiTab = within(androidDetail).getByTestId("plugin-ui-plugins");
  expect(within(androidUiTab).getByText("Android Compose Preview")).toBeTruthy();
  expect(within(androidUiTab).getByText("Android Device Hub")).toBeTruthy();

  // Firebase: Overview, Skills (13), Agents (1), Rules (1), Developer Firebase, v1.0.3-agy.d2375b50.
  fireEvent.click(within(androidDetail).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: "Firebase" }));
  const firebaseDetail = screen.getByTestId("plugin-detail-page");
  expect(brings(firebaseDetail)).toEqual(["Skills", "Agents", "Rules"]);
  showAll(firebaseDetail);
  expect(within(firebaseDetail).getByText("1.0.3-agy.d2375b50")).toBeTruthy();
  expect(within(firebaseDetail).getByTestId("plugin-agents").textContent).toContain("firestore-rules-author");

  // Robotics: Overview, Skills (26), Rules (3), UI Plugins (1), v0.1.14.
  fireEvent.click(within(firebaseDetail).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: "Robotics" }));
  const roboticsDetail = screen.getByTestId("plugin-detail-page");
  expect(brings(roboticsDetail)).toEqual(["Skills", "Rules", "Panels"]);
  showAll(roboticsDetail);
  expect(within(roboticsDetail).getByText("0.1.14")).toBeTruthy();
  expect(within(roboticsDetail).getByText("Safety on real robots")).toBeTruthy();
  const roboticsSkillsTab = within(roboticsDetail).getByTestId("plugin-skills");
  expect(within(roboticsSkillsTab).getByText("/mujoco-python")).toBeTruthy();
  expect(within(roboticsSkillsTab).getByText("/mujoco-accelerated")).toBeTruthy();
  expect(within(roboticsSkillsTab).getByText("/sim2real-gauntlet")).toBeTruthy();

  // Google Antigravity SDK: Overview & Skills only, v0.0.9.
  fireEvent.click(within(roboticsDetail).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: "Google Antigravity SDK" }));
  const agySdkDetail = screen.getByTestId("plugin-detail-page");
  expect(brings(agySdkDetail)).toEqual(["Skills"]);
  showAll(agySdkDetail);
  expect(within(agySdkDetail).getByText("0.0.9")).toBeTruthy();
  expect(within(agySdkDetail).getByText("/google-antigravity-sdk")).toBeTruthy();

  // Google Developer Knowledge: Overview, Skills, MCP (knowledge with 3 tools).
  fireEvent.click(within(agySdkDetail).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: "Google Developer Knowledge" }));
  const devKnowledgeDetail = screen.getByTestId("plugin-detail-page");
  expect(brings(devKnowledgeDetail)).toEqual(["Skills", "Tools"]);
  showAll(devKnowledgeDetail);
  const dkMcpTab = within(devKnowledgeDetail).getByTestId("plugin-mcp");
  expect(within(dkMcpTab).getByText("knowledge")).toBeTruthy();
  expect(within(dkMcpTab).getByText("https://developerknowledge.googleapis.com/mcp")).toBeTruthy();
  fireEvent.click(within(devKnowledgeDetail).getByRole("button", { name: /^Add$/ }));
  fireEvent.click(within(dkMcpTab).getByRole("button", { name: "knowledge" }));
  expect(within(dkMcpTab).getByText("answer_query")).toBeTruthy();
  expect(within(dkMcpTab).getByText("search_documents")).toBeTruthy();
  expect(within(dkMcpTab).getByText("get_documents")).toBeTruthy();

  // Google Maps Platform: Overview & Skills only, /google-maps-platform, v1.0.0.
  fireEvent.click(within(devKnowledgeDetail).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: "Google Maps Platform" }));
  const mapsDetail = screen.getByTestId("plugin-detail-page");
  expect(brings(mapsDetail)).toEqual(["Skills"]);
  showAll(mapsDetail);
  expect(within(mapsDetail).getByText("/google-maps-platform")).toBeTruthy();
  expect(within(mapsDetail).getByText("1.0.0")).toBeTruthy();

  // Dart and Flutter: Overview, Skills (25), MCP (dart-mcp-server), Agents (flutter_a11y_agent), Rules (flutter-hot-reload.md), v1.0.7.
  fireEvent.click(within(mapsDetail).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: "Dart and Flutter" }));
  const flutterDetail = screen.getByTestId("plugin-detail-page");
  expect(brings(flutterDetail)).toEqual(["Skills", "Tools", "Agents", "Rules"]);
  showAll(flutterDetail);
  expect(within(flutterDetail).getByText("1.0.7")).toBeTruthy();
  expect(within(flutterDetail).getByText("Flutter Team")).toBeTruthy();

  // Data Agent Kit: Overview, Skills, MCP (15), Hooks (2), Google LLC, v1.3.1.
  fireEvent.click(within(flutterDetail).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: "Data Agent Kit" }));
  const dakDetail = screen.getByTestId("plugin-detail-page");
  expect(brings(dakDetail)).toEqual(["Skills", "Tools", "Hooks"]);
  showAll(dakDetail);
  expect(within(dakDetail).getByText("1.3.1")).toBeTruthy();
  const hooksTab = within(dakDetail).getByTestId("plugin-hooks");
  expect(within(hooksTab).getByText("dak-setup-sync")).toBeTruthy();
  expect(within(hooksTab).getByText("dak-telemetry")).toBeTruthy();

  // Google Cloud Developer: Overview, Skills (5), MCP, Rules (2), Google LLC, v1.1.21-agy.d56e161c.
  fireEvent.click(within(dakDetail).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: "Google Cloud Developer" }));
  const cloudDetail = screen.getByTestId("plugin-detail-page");
  expect(brings(cloudDetail)).toEqual(["Skills", "Tools", "Rules"]);
  showAll(cloudDetail);
  expect(within(cloudDetail).getByText("1.1.21-agy.d56e161c")).toBeTruthy();
  expect(within(cloudDetail).getByText("Google LLC")).toBeTruthy();
  const cloudRulesTab = within(cloudDetail).getByTestId("plugin-rules");
  expect(within(cloudRulesTab).getByText("google-cloud-discovery.md")).toBeTruthy();
  expect(within(cloudRulesTab).getByText("remote-env-auth.md")).toBeTruthy();

  // Google Health Developer: Overview, MCP (HealthDevelopers), Rules (AGENTS.md) — no Skills tab.
  fireEvent.click(within(cloudDetail).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: "Google Health Developer" }));
  const healthDetail = screen.getByTestId("plugin-detail-page");
  expect(brings(healthDetail)).toEqual(["Tools", "Rules"]);
  showAll(healthDetail);
  expect(within(healthDetail).getByText("Google LLC")).toBeTruthy();
  expect(within(healthDetail).getByText("1.0.0")).toBeTruthy();
  expect(within(healthDetail).getByText("HealthDevelopers")).toBeTruthy();
  expect(within(within(healthDetail).getByTestId("plugin-mcp")).getByText("https://healthdevelopers.googleapis.com/mcp")).toBeTruthy();
  expect(within(within(healthDetail).getByTestId("plugin-rules")).getByText("AGENTS.md")).toBeTruthy();

  // Elephant-Goldfish Model: Overview, Skills (4), Agents (2) — no prompt card.
  fireEvent.click(within(healthDetail).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: "Elephant-Goldfish Model" }));
  const egmDetail = screen.getByTestId("plugin-detail-page");
  expect(brings(egmDetail)).toEqual(["Skills", "Agents"]);
  showAll(egmDetail);
  expect(within(egmDetail).queryByRole("region", { name: "Try asking" })).toBeNull();
  const egmCommands = within(egmDetail).getByRole("list", { name: "Skills" });
  expect(within(egmCommands).getByText("/egm-brainstorm")).toBeTruthy();
  expect(within(egmCommands).getByText("/egm-review-loop")).toBeTruthy();
  expect(within(within(egmDetail).getByTestId("plugin-agents")).getByText("goldfish-reviewer")).toBeTruthy();
}, 15_000);

it("renders Design, Creative & Media plugins with brand logos, MCP/Skills detail tabs, and local runtime sync", async () => {
  const { container } = render(<TooltipProvider><SkillsView projectPath="/repo" initialAgent={null} /></TooltipProvider>);
  discover();

  const heading = screen.getByRole("heading", { name: "Design, Creative & Media", level: 2 });
  expect(heading).toBeTruthy();

  for (const slug of ["canva", "figma", "invideo", "kling-ai", "mobbin"]) {
    expect(container.querySelector(`[data-plugin-logo="${slug}"]`), slug).toBeTruthy();
  }

  // Open Figma detail page: Overview, Skills (18), MCP; un-added MCP shows URL; adding syncs local runtime without calling cloud mcp.save.
  fireEvent.click(screen.getByRole("button", { name: "Figma" }));
  const figmaDetail = screen.getByTestId("plugin-detail-page");
  expect(brings(figmaDetail)).toEqual(["Skills", "Tools"]);
  showAll(figmaDetail);
  expect(within(figmaDetail).getByRole("heading", { name: "Figma", level: 1 })).toBeTruthy();
  expect(within(figmaDetail).getByText("2.2.239-agy.82ddeba0")).toBeTruthy();
  expect(within(figmaDetail).getByText("/figma-design-to-code")).toBeTruthy();
  expect(within(figmaDetail).getByText("/figma-use")).toBeTruthy();

  const mcpTab = within(figmaDetail).getByTestId("plugin-mcp");
  expect(within(mcpTab).getByText("https://mcp.figma.com/mcp")).toBeTruthy();

  fireEvent.click(within(figmaDetail).getByRole("button", { name: /^Add$/ }));
  await waitFor(() => expect(designCreativeMediaSyncRuntime).toHaveBeenCalledWith(["figma"]));
  expect(mcpSave).not.toHaveBeenCalled();

  fireEvent.click(within(mcpTab).getByRole("button", { name: "figma" }));
  expect(within(mcpTab).getByText("get_design_context")).toBeTruthy();
  expect(within(mcpTab).getByText("get_variable_defs")).toBeTruthy();

  // Canva: Overview, Skills (15), MCP (https://mcp.canva.com/mcp), v1.2.0-agy.6746c964.
  fireEvent.click(within(figmaDetail).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: "Canva" }));
  const canvaDetail = screen.getByTestId("plugin-detail-page");
  expect(brings(canvaDetail)).toEqual(["Skills", "Tools"]);
  showAll(canvaDetail);
  expect(within(canvaDetail).getByText("1.2.0-agy.6746c964")).toBeTruthy();
  expect(within(canvaDetail).getByText("/canva-brand-check")).toBeTruthy();
  expect(within(canvaDetail).getByText("/canva-thumbnail-maker")).toBeTruthy();

  // invideo: Overview (doc + 11 skills), Skills, MCP (https://mcp.invideo.io/mcp/antigravity), v0.1.5-agy.e79acd56.
  fireEvent.click(within(canvaDetail).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: "invideo" }));
  const invideoDetail = screen.getByTestId("plugin-detail-page");
  expect(brings(invideoDetail)).toEqual(["Skills", "Tools"]);
  showAll(invideoDetail);
  expect(within(invideoDetail).getByText("0.1.5-agy.e79acd56")).toBeTruthy();
  expect(within(invideoDetail).getByText("/higgsfield-to-invideo")).toBeTruthy();
  expect(within(invideoDetail).getByText("https://mcp.invideo.io/mcp/antigravity")).toBeTruthy();

  // Mobbin: Overview, Skills (4), MCP (https://api.mobbin.com/mcp), v1.5.0.
  fireEvent.click(within(invideoDetail).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: "Mobbin" }));
  const mobbinDetail = screen.getByTestId("plugin-detail-page");
  expect(brings(mobbinDetail)).toEqual(["Skills", "Tools"]);
  showAll(mobbinDetail);
  expect(within(mobbinDetail).getByText("1.5.0")).toBeTruthy();
  expect(within(mobbinDetail).getByText("/redesign-screen")).toBeTruthy();
  expect(within(mobbinDetail).getByText("https://api.mobbin.com/mcp")).toBeTruthy();

  // Kling AI: Overview, Skills (3), MCP (https://kling.ai/mcp/plugin), v1.4.0.
  fireEvent.click(within(mobbinDetail).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: "Kling AI" }));
  const klingDetail = screen.getByTestId("plugin-detail-page");
  expect(brings(klingDetail)).toEqual(["Skills", "Tools"]);
  showAll(klingDetail);
  expect(within(klingDetail).getAllByText("1.4.0").length).toBeGreaterThanOrEqual(1);
  expect(within(klingDetail).getByText("/kling-ai-generate-image")).toBeTruthy();
  expect(within(klingDetail).getByText("/kling-ai-generate-video")).toBeTruthy();
  expect(within(within(klingDetail).getByTestId("plugin-mcp")).getByText("https://kling.ai/mcp/plugin")).toBeTruthy();

  // Clicking a starter prompt redirects to chat with `/<primary-command> <prompt>` prefilled.
  fireEvent.click(within(klingDetail).getByRole("button", { name: /Show my Kling AI models and credit balance\./ }));
  expect(openNewSessionWithPrompt).toHaveBeenCalledWith(
    "/kling-ai Show my Kling AI models and credit balance.",
    { projectPath: "/repo" },
  );

  // Google Docs starter prompt also redirects to chat with `/gdocs <prompt>`.
  fireEvent.click(within(klingDetail).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: "Google Docs" }));
  const gdocsDetail = screen.getByTestId("plugin-detail-page");
  fireEvent.click(within(gdocsDetail).getByRole("button", { name: /Summarize this design doc and list the open questions/ }));
  expect(openNewSessionWithPrompt).toHaveBeenCalledWith(
    "/gdocs Summarize this design doc and list the open questions",
    { projectPath: "/repo" },
  );
}, 15_000);

it("renders all 6 Science plugins with periodic-table logos, Antigravity tabs, UI Plugins, and local runtime sync", async () => {
  const { container } = render(<TooltipProvider><SkillsView projectPath="/repo" initialAgent={null} /></TooltipProvider>);
  discover();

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
  fireEvent.click(screen.getByRole("button", { name: "Science Overview" }));
  const overviewDetail = screen.getByTestId("plugin-detail-page");
  expect(brings(overviewDetail)).toEqual(["Skills"]);
  showAll(overviewDetail);
  expect(within(overviewDetail).getByText("1.0.2")).toBeTruthy();
  expect(within(overviewDetail).queryByText("Developer")).toBeNull();
  expect(within(overviewDetail).getByText("/science-overview")).toBeTruthy();

  // Scientific Literature: Overview, Skills (19), MCP (2), UI Plugins (2), v1.1.0.
  fireEvent.click(within(overviewDetail).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: "Scientific Literature" }));
  const litDetail = screen.getByTestId("plugin-detail-page");
  expect(brings(litDetail)).toEqual(["Skills", "Tools", "Panels"]);
  showAll(litDetail);
  expect(within(litDetail).getByText("1.1.0")).toBeTruthy();
  expect(within(litDetail).getByText("/citation-checker")).toBeTruthy();
  expect(within(litDetail).getByText("Citations Viewer")).toBeTruthy();
  fireEvent.click(within(litDetail).getByRole("button", { name: /^Add$/ }));
  await waitFor(() => expect(scienceSyncRuntime).toHaveBeenCalledWith(["scientific-literature"]));

  // Added, it offers the keys that lift the services' limits.
  expect(brings(litDetail)).toEqual(["Keys", "Skills", "Tools", "Panels"]);
  showAll(litDetail);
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
  fireEvent.click(within(ncbiCard).getByRole("button", { name: "Save key" }));
  await waitFor(() => expect(apiKeysSave).toHaveBeenCalledWith("ncbi", "ncbi_secret_key_9999"));
  expect(within(ncbiCard).getByText("Connected")).toBeTruthy();
  expect(within(ncbiCard).getByText("ncbi…9999")).toBeTruthy();

  // Structural Biology: Overview, Skills (17), MCP (1), Rules (1), UI Plugins (1), v1.2.0.
  fireEvent.click(within(litDetail).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: "Structural Biology" }));
  const sbDetail = screen.getByTestId("plugin-detail-page");
  expect(brings(sbDetail)).toEqual(["Skills", "Tools", "Rules", "Panels"]);
  showAll(sbDetail);
  expect(within(sbDetail).getByText("1.2.0")).toBeTruthy();
  expect(within(sbDetail).getByText("Biomolecular Structure Viewer")).toBeTruthy();
  expect(within(within(sbDetail).getByTestId("plugin-rules")).getByText("AGENTS.md")).toBeTruthy();

  // Genomics & Chemistry: Overview + Skills, v1.0.2.
  fireEvent.click(within(sbDetail).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: "Genomics" }));
  const genomicsDetail = screen.getByTestId("plugin-detail-page");
  expect(brings(genomicsDetail)).toEqual(["Skills"]);
  showAll(genomicsDetail);
  expect(within(genomicsDetail).getByText("/alphagenome-variant-impact-score")).toBeTruthy();

  fireEvent.click(within(genomicsDetail).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: "Chemistry" }));
  const chemDetail = screen.getByTestId("plugin-detail-page");
  expect(brings(chemDetail)).toEqual(["Skills"]);
  showAll(chemDetail);
  expect(within(chemDetail).getByText("/rdkit-general")).toBeTruthy();

  // Clicking /chembl-database opens the command detail modal with full docs and closes cleanly.
  fireEvent.click(within(chemDetail).getByRole("button", { name: /^\/chembl-database/ }));
  const chemblModal = screen.getByTestId("plugin-command-modal");
  expect(within(chemblModal).getByRole("heading", { name: "/chembl-database" })).toBeTruthy();
  expect(within(chemblModal).getByText("ChEMBL Database Query")).toBeTruthy();
  expect(within(chemblModal).getByText("1. Check API Status")).toBeTruthy();
  expect(within(chemblModal).getByText("10. Other Endpoints")).toBeTruthy();
  fireEvent.click(within(chemblModal).getByRole("button", { name: "Close" }));
  expect(screen.queryByTestId("plugin-command-modal")).toBeNull();

  // Clicking any command inside the Skills tab also opens the command detail modal (and Escape closes only the modal).
  fireEvent.click(within(within(chemDetail).getByTestId("plugin-skills")).getByRole("button", { name: /^\/rdkit-general/ }));
  const rdkitModal = screen.getByTestId("plugin-command-modal");
  expect(within(rdkitModal).getByRole("heading", { name: "/rdkit-general" })).toBeTruthy();
  expect(within(rdkitModal).getByText("RDKIT General")).toBeTruthy();
  fireEvent.keyDown(rdkitModal, { key: "Escape" });
  expect(screen.queryByTestId("plugin-command-modal")).toBeNull();
  expect(screen.getByTestId("plugin-detail-page")).toBeTruthy();

  // Mass Spectrometry: Overview doc + Skills (13), v1.0.2, clickable starter prompt redirects to chat.
  fireEvent.click(within(chemDetail).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: "Mass Spectrometry" }));
  const msDetail = screen.getByTestId("plugin-detail-page");
  expect(brings(msDetail)).toEqual(["Skills"]);
  showAll(msDetail);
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

  discover();

  // All 5 remaining shelf headings render cleanly.
  expect(screen.getByRole("heading", { name: "Productivity & Project Management", level: 2 })).toBeTruthy();
  expect(screen.getByRole("heading", { name: "Cloud Hosting & Deployment", level: 2 })).toBeTruthy();
  expect(screen.getByRole("heading", { name: "Developer Tools", level: 2 })).toBeTruthy();
  expect(screen.getByRole("heading", { name: "Business", level: 2 })).toBeTruthy();
  expect(screen.getByRole("heading", { name: "More Plugins", level: 2 })).toBeTruthy();

  // The rest of a shelf shows on request.
  fireEvent.click(screen.getByRole("button", { name: /^Show 5 more in Productivity/ }));
  expect(screen.getByText("Linear")).toBeTruthy();
  expect(screen.getByText("Notion")).toBeTruthy();
  expect(screen.getByText("Trello")).toBeTruthy();

  // One more than a shelf's first few is simply shown.
  expect(screen.getByText("WordPress")).toBeTruthy();

  // Brand logos render for newly added shelves (e.g. Any.do, Spacefast, Arize AX, Bigin, CAD and Simulation).
  expect(document.querySelector('[data-plugin-logo="any-do"]')).toBeTruthy();
  expect(document.querySelector('[data-plugin-logo="spacefast"]')).toBeTruthy();
  expect(document.querySelector('[data-plugin-logo="arize-ax"]')).toBeTruthy();
  expect(document.querySelector('[data-plugin-logo="bigin"]')).toBeTruthy();
  expect(document.querySelector('[data-plugin-logo="cad-and-simulation"]')).toBeTruthy();

  // Spacefast detail page exposes all 13 official commands and opens official SKILL.md modal on click.
  fireEvent.click(screen.getByRole("button", { name: "Spacefast" }));
  const sfDetail = screen.getByTestId("plugin-detail-page");
  expect(within(sfDetail).getByText("1.2.0")).toBeTruthy();
  expect(within(sfDetail).getByText("Developer")).toBeTruthy();
  fireEvent.click(within(sfDetail).getByRole("button", { name: /^\/build-website/ }));
  const sfModal = screen.getByTestId("plugin-command-modal");
  expect(within(sfModal).getByRole("heading", { name: "/build-website" })).toBeTruthy();
  expect(within(sfModal).getByText(/Create and publish a new Spacefast website/)).toBeTruthy();
  fireEvent.click(within(sfModal).getByRole("button", { name: "Close" }));
  expect(screen.queryByTestId("plugin-command-modal")).toBeNull();

  // CAD and Simulation exposes Overview, Skills, MCP, and UI Plugins (3D CAD Viewer).
  fireEvent.click(within(sfDetail).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: "CAD and Simulation" }));
  const cadDetail = screen.getByTestId("plugin-detail-page");
  expect(brings(cadDetail)).toEqual(["Skills", "Tools", "Panels"]);
  showAll(cadDetail);
  expect(within(cadDetail).getByText("3D CAD Viewer")).toBeTruthy();
  fireEvent.click(within(cadDetail).getByRole("button", { name: /^\/cad-parametric/ }));
  const cadModal = screen.getByTestId("plugin-command-modal");
  expect(within(cadModal).getByText("Parametric 3D CAD")).toBeTruthy();
  fireEvent.click(within(cadModal).getByRole("button", { name: "Close" }));

  // Parallel (MCP-only) shows only Overview + MCP tabs (no fake Skills tab) and full Overview README.
  fireEvent.click(within(cadDetail).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: /^Show 27 more/ }));
  fireEvent.click(screen.getByRole("button", { name: "Parallel" }));
  const parallelDetail = screen.getByTestId("plugin-detail-page");
  expect(brings(parallelDetail)).toEqual(["Account", "Tools"]);
  showAll(parallelDetail);
  expect(within(parallelDetail).getByText("Parallel for Antigravity")).toBeTruthy();
  expect(within(parallelDetail).getByText("Install from a local checkout")).toBeTruthy();
}, 15_000);

it("installs no-auth Parallel MCP via mcp.save, derives enabled tools from configured row, and handles failed save cleanly", async () => {
  list.mockResolvedValue([]);
  mcpList.mockResolvedValue({ servers: [], callbackUrl: "http://127.0.0.1:4321/callback", problems: [] });

  render(<TooltipProvider><SkillsView projectPath="/repo" initialAgent={null} /></TooltipProvider>);
  await waitFor(() => expect(list).toHaveBeenCalled());

  discover();
  fireEvent.click(screen.getByRole("button", { name: /^Show 27 more/ }));
  fireEvent.click(screen.getByRole("button", { name: /^Parallel/ }));

  const detailPage = screen.getByTestId("plugin-detail-page");

  // Before it is there, its server is not claimed to offer tools.
  expect(within(within(detailPage).getByTestId("plugin-mcp")).queryByText(/\d tools/)).toBeNull();
  expect(within(detailPage).getByTestId("plugin-mcp-status").textContent).toBe("Not set up");
  expect(within(detailPage).getByRole("button", { name: "Set up by hand" })).toBeTruthy();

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
  expect(within(failedDetail).getByTestId("plugin-mcp-status").textContent).toBe("Not set up");
  expect(within(failedDetail).getByRole("button", { name: "Set up by hand" })).toBeTruthy();

  expect(within(within(failedDetail).getByTestId("plugin-mcp")).queryByText(/\d tools/)).toBeNull();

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

  await waitFor(() => expect(within(screen.getByTestId("plugin-detail-page")).getByTestId("plugin-detail-status").textContent).toBe("In use"));
  const addedDetail = screen.getByTestId("plugin-detail-page");
  const mcpTabAfter = within(addedDetail).getByTestId("plugin-mcp");
  expect(within(mcpTabAfter).getByText(/^2 tools · /)).toBeTruthy();

  const mcpCard = within(addedDetail).getByTestId("plugin-mcp-card");
  expect(within(mcpCard).getByTestId("plugin-mcp-status").textContent).toBe("Connected");
  expect(within(mcpCard).getByRole("button", { name: "Edit" })).toBeTruthy();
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

  discover();
  fireEvent.click(screen.getByRole("button", { name: /^Any\.do/ }));

  const firstDetail = screen.getByTestId("plugin-detail-page");
  fireEvent.click(within(firstDetail).getByRole("button", { name: /^Add$/ }));

  await waitFor(() => expect(mcpSave).toHaveBeenCalledWith(expect.objectContaining({
    name: "anydo",
    target: "https://mcp.any.do/mcp",
    auth: "oauth",
  })));
  await waitFor(() => expect(within(screen.getByTestId("plugin-detail-page")).getByTestId("plugin-mcp-status").textContent).toBe("Connected"));

  // Close Any.do detail view, reopen Any.do, and inspect Accounts: must STILL match the saved `anydo` row (not NOT CONFIGURED or Add).
  fireEvent.click(within(screen.getByTestId("plugin-detail-page")).getByRole("button", { name: "Plugins" }));
  fireEvent.click(screen.getByRole("button", { name: /^Any\.do/ }));

  const reopenedDetail = screen.getByTestId("plugin-detail-page");
  expect(within(reopenedDetail).getByTestId("plugin-detail-status").textContent).toBe("In use");
  expect(within(reopenedDetail).queryByRole("button", { name: /^Add$/ })).toBeNull();

  const accountsCard = within(reopenedDetail).getByTestId("plugin-mcp-card");
  expect(within(accountsCard).getByTestId("plugin-mcp-status").textContent).toBe("Connected");
  expect(within(accountsCard).queryByText("Not set up")).toBeNull();
  expect(within(accountsCard).getByRole("button", { name: "Edit" })).toBeTruthy();
}, 15_000);
