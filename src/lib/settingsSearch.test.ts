import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SETTINGS_ROWS } from "@/components/settings/settingsRegistry";
import { noteExperimentalSettings } from "@/lib/experimentalSettings";
import { setPrefs } from "@/lib/prefs";
import { settingOffered } from "@/lib/settingsSections";
import { groupSettingsByPage, searchSettings, SETTINGS_SEARCH_LIMIT, settingsSearchSummary } from "./settingsSearch";

const orchestratorRuns = (on: boolean) => noteExperimentalSettings({ nativeCodex: false, sessionCost: false, orchestratorRuns: on, localVmTasks: false });
const localVmTasks = (on: boolean) => noteExperimentalSettings({ nativeCodex: false, sessionCost: false, orchestratorRuns: false, localVmTasks: on });
const bots = (on: boolean) => noteExperimentalSettings({ nativeCodex: false, sessionCost: false, orchestratorRuns: false, localVmTasks: false, opencode: false, bots: on });
const openCode = (on: boolean) => noteExperimentalSettings({ nativeCodex: false, sessionCost: false, orchestratorRuns: false, localVmTasks: false, opencode: on });

beforeEach(() => orchestratorRuns(false));
afterEach(() => orchestratorRuns(false));

describe("settings row search", () => {
  it("uses Appearance for the current section, not as a legacy alias for General", () => {
    const matches = searchSettings("appearance");
    expect(matches.map((match) => match.id)).toEqual(expect.arrayContaining(["appearance.theme", "appearance.mode"]));
    expect(matches.every((match) => match.section === "appearance")).toBe(true);
  });

  // Every old name still finds its row, on the one page that has it now.
  it.each([
    ["second opinion", "general.secondOpinionButton", "Chats"],
    ["font size", "general.textSize", "Appearance"],
    ["zoom", "general.textSize", "Appearance"],
    ["transcript layout", "general.transcriptLayout", "Chats"],
    ["reorder", "general.customOrder", "Appearance"],
    ["status bar", "general.statusBar", "Appearance"],
    ["usage", "general.usage", "Appearance"],
    ["resources", "general.resources", "Appearance"],
    ["usage display", "general.usageDisplay", "Appearance"],
    ["auto-refresh", "general.usageRefresh", "Appearance"],
    ["website links", "general.websiteLinks", "Browser and links"],
    ["link actions", "general.linkActions", "Browser and links"],
    ["autocorrect", "general.autocorrect", "Chats"],
    ["computer use", "general.computerUse", "Limits and safety"],
    ["allow read-only commands", "agents.readOnlyCommands", "Limits and safety"],
    ["executable", "agents.executable", "Agents"],
    ["default new tab", "advanced.defaultNewTab", "Terminal and folders"],
  ])("still finds %s by its old name (%s)", (query, id, sectionTitle) => {
    expect(searchSettings(query)).toEqual(expect.arrayContaining([expect.objectContaining({ id, sectionTitle })]));
  });

  // What people type, not what the row is called.
  it.each([
    ["how do I turn off the sounds?", "general.sounds"],
    ["make text bigger", "general.textSize"],
    ["change the font", "appearance.interfaceFont"],
    ["dark mode", "appearance.mode"],
    ["enter to send", "general.sendKey"],
    ["open links in chrome", "general.websiteLinks"],
    ["keep awake", "devices.keepAwake"],
    ["microphone", "transcription.microphone"],
    ["alerts", "general.notifications"],
    ["sign out", "account.identity"],
    ["api key", "agents.setup"],
    ["disk space", "storage.leftovers"],
    ["new version", "about.checkUpdates"],
    ["invite", "organizations.members"],
    ["invoice", "organizations.billing"],
  ])("finds “%s” (%s)", (query, id) => {
    expect(searchSettings(query).slice(0, 5).map((match) => match.id)).toContain(id);
  });

  it("reads the words exactly as typed first, and a word like “when” alone still counts", () => {
    expect(searchSettings("when quitting")[0].id).toBe("general.quitBehavior");
    expect(searchSettings("turn off zzqx")).toEqual([]);
  });

  it("finds a row by the longer explanation behind its More", () => {
    expect(searchSettings("autopilot pull request").map((match) => match.id)).toContain("agents.archiveIdle");
  });

  // PRO-463: Stats & usage is a page of Settings, found by its name and by each of its sections.
  it.each([
    ["stats", "stats.activity"],
    ["agents spawned", "stats.activity"],
    ["prs created", "stats.activity"],
    ["usage limits", "stats.accountLimits"],
    ["usage analytics", "stats.analytics"],
    ["token mix", "stats.analytics"],
    ["daily intensity", "stats.analytics"],
  ])("finds %s on Usage (%s)", (query, id) => {
    expect(searchSettings(query)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id, section: "stats", sectionTitle: "Usage" }),
    ]));
  });

  it("ranks a title match ahead of a description match ahead of a search term", () => {
    // Each starts with the word: "When quitting TerminalX", "When a teammate…", and the search term "when".
    const ids = searchSettings("when").map((match) => match.id);
    const title = ids.indexOf("general.quitBehavior");
    const description = ids.indexOf("general.mentionNotifications");
    const term = ids.indexOf("storage.mergedCleanup");
    expect(searchSettings("when")[0].row.title).toMatch(/^When/);
    expect(title).toBeGreaterThanOrEqual(0);
    expect(description).toBeGreaterThan(title);
    expect(term).toBeGreaterThan(description);
  });

  it("puts the row called what was typed first, then the row that used to be called that", () => {
    expect(searchSettings("send key")[0].id).toBe("general.sendKey");
    expect(searchSettings("theme")[0].id).toBe("appearance.theme");
    expect(searchSettings("worktree folder")[0].id).toBe("repositories.workspacesPath");
    expect(searchSettings("website links")[0].id).toBe("general.websiteLinks");
  });

  it("finds the font rows for 'font', and only those", () => {
    const ids = searchSettings("font").map((match) => match.id);
    expect(ids).toContain("general.textSize");
    // Not every row whose description happens to hold an f, an o, an n and a t in order.
    expect(new Set(ids)).toEqual(new Set([
      "general.textSize",
      "appearance.interfaceFont",
      "appearance.codeFont",
      "appearance.codeLigatures",
      "appearance.terminalFont",
      "appearance.terminalFontSize",
    ]));
  });

  it("finds nothing for a mistyped second word, as the empty state expects", () => {
    expect(searchSettings("dark mdoe")).toEqual([]);
    expect(searchSettings("dark mode").map((match) => match.id)).toContain("appearance.mode");
  });

  it("forgives a typo in a title but not in a description", () => {
    expect(searchSettings("sonuds")).toEqual([]);
    expect(searchSettings("thme").map((match) => match.id)).toContain("appearance.theme");
  });

  it("keeps finding what the old section search found, now as rows", () => {
    const first = (query: string) => searchSettings(query)[0]?.id;
    expect(first("data privacy")).toBe("account.dataPrivacy");
    expect(first("archive script")).toBe("repositories.scripts");
    expect(first("setup script")).toBe("repositories.scripts");
    expect(first("settings file")).toBe("general.settingsFile");
    expect(first("worktreeinclude")).toBe("repositories.filesToCopy");
    expect(first("files to copy")).toBe("repositories.filesToCopy");
    expect(first("variables")).toBe("environment.variables");
    // Settings → Local VMs is behind its Experimental switch, which is always found.
    expect(first("local vm")).toBe("experimental.localVmTasks");
    expect(searchSettings("hotkeys").map((match) => match.section)).toContain("shortcuts");
    expect(searchSettings("zzzz-no-such-setting")).toEqual([]);
  });

  it("finds the repository Actions, Preview URLs and Environment pages", () => {
    const first = (query: string) => searchSettings(query)[0]?.id;
    expect(first("preview urls")).toBe("repositories.previewUrls");
    expect(first("localhost port")).toBe("repositories.previewUrls");
    expect(first("dev server")).toBe("repositories.actions");
    expect(searchSettings("actions").map((match) => match.id)).toContain("repositories.actions");
    expect(first("dotenv")).toBe("repositories.environment");
    expect(searchSettings("keychain").map((match) => match.id)).toContain("repositories.environment");
  });

  it("finds every project row under 'Projects', by its new name and the old one (PRO-131)", () => {
    const first = (query: string) => searchSettings(query)[0]?.id;
    expect(first("worktree folder")).toBe("repositories.workspacesPath");
    expect(first("workspaces path")).toBe("repositories.workspacesPath");
    expect(first("root path")).toBe("repositories.rootPath");
    expect(first("project templates")).toBe("projects.templates");
    for (const query of ["preview urls", "files to copy"]) {
      const [match] = searchSettings(query);
      expect(match.sectionTitle).toBe("Projects");
    }
    expect(searchSettings("project templates")[0].sectionTitle).toBe("Project templates");
    // Every row a project or the templates page holds is still found by its title.
    for (const row of SETTINGS_ROWS.filter((row) => (row.section === "repositories" || row.section === "projects") && settingOffered(row))) {
      expect(searchSettings(row.title).map((match) => match.id), row.id).toContain(row.id);
    }
  });

  it("returns the row, its page and highlight ranges for title and description", () => {
    const [sounds] = searchSettings("sounds");
    expect(sounds.id).toBe("general.sounds");
    expect(sounds.section).toBe("notifications");
    expect(sounds.sectionTitle).toBe("Notifications");
    expect(sounds.row.title).toBe("Sounds");
    expect(sounds.titleRanges).toEqual([{ start: 0, end: 6 }]);

    const tone = searchSettings("tone").find((match) => match.id === "general.sounds")!;
    expect(tone.titleRanges).toEqual([]);
    expect(tone.descriptionRanges.map(({ start, end }) => tone.row.description.slice(start, end))).toEqual(["tone"]);
  });

  it("marks the typed word in a title when the row's search terms are the better match", () => {
    const found = searchSettings("font").filter((match) => /font/i.test(match.row.title));
    expect(found.length).toBeGreaterThan(1);
    for (const match of found) {
      expect(match.titleRanges.map(({ start, end }) => match.row.title.slice(start, end).toLowerCase()), match.row.title).toContain("font");
    }
  });

  it("returns at most 30 rows", () => {
    expect(SETTINGS_SEARCH_LIMIT).toBe(30);
    expect(SETTINGS_ROWS.filter((row) => row.title.toLowerCase().includes("a")).length).toBeGreaterThan(30);
    expect(searchSettings("a")).toHaveLength(30);
  });

  it("finds nothing for a blank or unmatched query", () => {
    expect(searchSettings("")).toEqual([]);
    expect(searchSettings("   ")).toEqual([]);
    expect(searchSettings("zzzz-no-such-setting")).toEqual([]);
  });

  it("finds Orchestrator rows only while the Experimental switch is on, and hides the disabled Experimental toggle from search", () => {
    expect(searchSettings("budget").some((match) => match.section === "orchestrator")).toBe(false);
    // The Experimental orchestration toggle is hidden while disabled so search does not surface a dead row.
    expect(searchSettings("orchestration runs").map((match) => match.id)).not.toContain("experimental.orchestratorRuns");
    orchestratorRuns(true);
    const ids = searchSettings("budget").map((match) => match.id);
    expect(ids.slice(0, 2)).toEqual(["orchestrator.budgetDollars", "orchestrator.budgetPoints"]);
  });

  it("does not find a repository's Orchestrator row while the switch is off, and finds it the moment it is on", () => {
    // The row is on the Repositories page, which is always offered: the switch gates the row itself.
    const named = () => searchSettings("orchestrator").map((match) => match.id);
    expect(named()).not.toContain("repositories.orchestrator");
    expect(searchSettings("orchestrator").some((match) => match.row.id === "repositories.orchestrator" || match.section === "orchestrator")).toBe(false);
    expect(named()).not.toContain("experimental.orchestratorRuns");
    orchestratorRuns(true);
    expect(named()).toContain("repositories.orchestrator");
    expect(searchSettings("orchestrator")[0].row.title).toBe("Runs");
    orchestratorRuns(false);
    expect(named()).not.toContain("repositories.orchestrator");
  });

  it("offers every row behind a switch only while that switch is on, and every other row always", () => {
    const behind = SETTINGS_ROWS.filter((row) => "requires" in row && row.requires);
    expect(behind.map((row) => row.id)).toEqual(["agents.opencodeProviders", "repositories.orchestrator", "shortcuts.app.showIntro", "shortcuts.app.bots", "shortcuts.app.pauseAllBots"]);
    expect(behind.every((row) => !settingOffered(row))).toBe(true);
    orchestratorRuns(true);
    expect(behind.filter((row) => settingOffered(row)).map((row) => row.id)).toEqual(["repositories.orchestrator"]);
    openCode(true);
    expect(behind.filter((row) => settingOffered(row)).map((row) => row.id)).toEqual(["agents.opencodeProviders"]);
    bots(true);
    expect(behind.filter((row) => settingOffered(row)).map((row) => row.id)).toEqual(["shortcuts.app.bots", "shortcuts.app.pauseAllBots"]);
    expect(searchSettings("bots").map((match) => match.id)).toContain("shortcuts.app.bots");
    bots(false);
    expect(searchSettings("bots").map((match) => match.id)).not.toContain("shortcuts.app.bots");
    // The intro's switch is this app's own preference (PRO-241), not the runtime's.
    setPrefs({ introSlides: true });
    expect(behind.filter((row) => settingOffered(row)).map((row) => row.id)).toEqual(["shortcuts.app.showIntro"]);
    setPrefs({ introSlides: false });
    orchestratorRuns(false);
    // Off until the switches are read, as for a section.
    expect(SETTINGS_ROWS.filter((row) => !("requires" in row && row.requires) && !("macOnly" in row && row.macOnly) && row.section !== "orchestrator" && row.section !== "localVms" && row.section !== "machines" && row.section !== "mcp" && row.section !== "defaultModels" && row.section !== "prompts").every((row) => settingOffered(row))).toBe(true);
  });

  it("finds Local VMs rows only while their Experimental switch is on", () => {
    const named = () => searchSettings("local vm").map((match) => match.id);
    expect(named()).not.toContain("localVms.tasks");
    expect(named()).toContain("experimental.localVmTasks");
    localVmTasks(true);
    expect(named()).toContain("localVms.tasks");
    localVmTasks(false);
    expect(named()).not.toContain("localVms.tasks");
  });

  it("finds Settings → Machines rows whatever the Experimental switches say (PRO-360)", () => {
    const named = () => searchSettings("pairing code").map((match) => match.id);
    noteExperimentalSettings({ nativeCodex: false, orchestratorRuns: false, localVmTasks: false });
    expect(named()).toContain("machines.pairingCode");
    expect(searchSettings("machines").map((match) => match.id)).not.toContain("experimental.machines");
  });

  it("finds global and repository Swarm rows even while orchestratorRuns is off", () => {
    orchestratorRuns(false);
    const ids = searchSettings("swarm").map((match) => match.id);
    expect(ids).toContain("swarm.enabledByDefault");
    expect(ids).toContain("repositories.swarm");
  });

  it("groups matches by page in order of their best match and counts them", () => {
    const matches = searchSettings("sidebar");
    const pages = groupSettingsByPage(matches);
    expect(pages.map((page) => page.section)).toEqual([...new Set(matches.map((match) => match.section))]);
    expect(pages.flatMap((page) => page.matches)).toHaveLength(matches.length);
    for (const page of pages) for (const match of page.matches) expect(match.section).toBe(page.section);
    expect(pages.find((page) => page.section === "appearance")?.title).toBe("Appearance");
    expect(settingsSearchSummary(matches)).toBe(`${matches.length} settings on ${pages.length} pages`);
    expect(settingsSearchSummary(searchSettings("sounds").slice(0, 1))).toBe("1 setting on 1 page");
    expect(settingsSearchSummary([])).toBe("0 settings on 0 pages");
  });
});
