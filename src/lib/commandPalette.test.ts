import { describe, expect, it } from "vitest";
import {
  buildCloudPaletteProjects,
  buildMachinePaletteSessions,
  buildMachinePaletteSessionTabs,
  buildPaletteIndex,
  movePaletteSelection,
  orderPaletteItems,
  sectionChoices,
  stepPaletteTab,
  PALETTE_TABS,
  paletteScopeShows,
  palettePlaceholder,
  paletteTabOf,
  parseSmartInput,
  searchPaletteIndex,
  withCloudProjects,
  withCloudSessions,
} from "./commandPalette";
import type { HarnessInfo, Project, SessionEntry, Workspace } from "@/types/session";

const projects: Project[] = [
  { path: "/code/raccoon", name: "Raccoon", lastOpened: "2026-09-01T00:00:00Z" },
  { path: "/code/site", name: "Website", lastOpened: "2026-08-01T00:00:00Z" },
];

const harnesses: HarnessInfo[] = [
  {
    id: "codex",
    name: "Codex",
    binary: "codex",
    available: true,
    installHint: "",
    installUrl: "",
    caps: { images: true, steer: true, permissionModes: true, effort: true, slashCommands: true, atMentions: true, fork: false, resume: true },
  },
];

const sessions: SessionEntry[] = [
  {
    id: "older",
    projectPath: "/code/raccoon",
    cwd: "/code/raccoon/.raccoon/worktrees/login",
    branch: "feature/login",
    worktreeRemoved: false,
    title: "Fix login redirect",
    created: "2026-08-30T00:00:00Z",
    modified: "2026-09-01T00:00:00Z",
    archived: false,
    pinned: false,
    tabs: [{ id: "tab-1", harness: "codex", model: "gpt", permissionMode: "auto", status: "idle", created: "", modified: "" }],
  },
  {
    id: "newer",
    projectPath: "/code/site",
    cwd: "/code/site",
    branch: "main",
    worktreeRemoved: false,
    title: "Landing page",
    created: "2026-09-02T00:00:00Z",
    modified: "2026-09-03T00:00:00Z",
    archived: false,
    pinned: false,
    tabs: [],
  },
];

const workspace: Workspace = {
  path: "/code/raccoon/.raccoon/worktrees/login",
  name: "login",
  branch: "feature/login",
  head: "abc",
  isMain: false,
  managed: true,
  uncommitted: 0,
  additions: 0,
  deletions: 0,
  unpushed: 1,
  ahead: 2,
  behind: 1,
};

describe("command palette index", () => {
  it("groups real store entities with their searchable secondary lines", () => {
    const index = buildPaletteIndex(sessions, projects, { "/code/raccoon": [workspace] }, harnesses);

    expect(index.sessions).toHaveLength(2);
    expect(index.workspaces[0].secondary).toBe("Raccoon · ↑2 ↓1");
    expect(index.projects.map((item) => item.primary)).toEqual(["Website", "Raccoon"]);
    expect(index.sessions.find((item) => item.sessionId === "older")?.secondary).toContain("Codex");
  });

  it("puts recent items first when empty and exact title matches first when searched", () => {
    const index = buildPaletteIndex(sessions, projects, { "/code/raccoon": [workspace] }, harnesses);

    expect(searchPaletteIndex(index, "").sessions.map((match) => match.item.sessionId)).toEqual(["newer", "older"]);
    const matches = searchPaletteIndex(index, "login").sessions;
    expect(matches[0].item.sessionId).toBe("older");
    expect(matches[0].primaryRanges).toEqual([{ start: 4, end: 9 }]);
  });

  it("indexes removed sessions by their original workspace instead of main", () => {
    const removed: SessionEntry = {
      ...sessions[0],
      id: "removed",
      cwd: "/code/raccoon",
      branch: "main",
      worktreeRemoved: true,
      removedWorkspace: { path: "/code/raccoon/.raccoon/worktrees/login", name: "login", branch: "feature/login" },
    };
    const item = buildPaletteIndex([removed], projects, { "/code/raccoon": [workspace] }, harnesses).sessions[0];

    expect(item.secondary).toContain("login (removed)");
    expect(searchPaletteIndex({ sessions: [item], projects: [], workspaces: [] }, "feature/login").sessions).toHaveLength(1);

    const legacy = buildPaletteIndex([{ ...removed, removedWorkspace: null }], projects, { "/code/raccoon": [workspace] }, harnesses).sessions[0];
    expect(legacy.secondary).toContain("Removed workspace (removed)");
    expect(legacy.secondary).not.toContain("main");
  });

  it("finds an archived session by its title, says it is archived, and keeps it out of the recent ones (#718)", () => {
    const archived: SessionEntry = { ...sessions[0], id: "archived", title: "Fix login cookie", archived: true, modified: "2026-09-05T00:00:00Z" };
    const index = buildPaletteIndex([...sessions, archived], projects, { "/code/raccoon": [workspace] }, harnesses);

    // Nothing typed: the recent sessions, of which an archived one, however recent, is not one.
    expect(searchPaletteIndex(index, "").sessions.map((match) => match.item.sessionId)).toEqual(["newer", "older"]);

    const found = searchPaletteIndex(index, "login cookie").sessions;
    expect(found.map((match) => match.item.sessionId)).toEqual(["archived"]);
    expect(found[0].item.archived).toBe(true);
    expect(found[0].item.secondary).toMatch(/ · Archived$/);
    expect(found[0].primaryRanges.length).toBeGreaterThan(0);
    // Its own name for the archive finds it too.
    expect(searchPaletteIndex(index, "archived").sessions.map((match) => match.item.sessionId)).toEqual(["archived"]);

    // As good a match as a live session, it comes after it, though it is newer.
    const both = searchPaletteIndex(index, "fix login").sessions.map((match) => match.item.sessionId);
    expect(both).toEqual(["older", "archived"]);
  });

  it("indexes tabs inside sessions so searching a tab title finds that tab directly (PRO-197)", () => {
    const withTabs: SessionEntry = {
      ...sessions[0],
      id: "api-fix",
      title: "api-fix",
      tabs: [
        { id: "tab-codex", harness: "codex", title: "Review the card layout", model: "gpt-5", permissionMode: "auto", status: "waiting", created: "", modified: "2026-09-02T00:00:00Z" },
        { id: "tab-claude", harness: "claude", title: "Audit permissions", model: "sonnet", permissionMode: "auto", status: "idle", created: "", modified: "2026-09-01T00:00:00Z" },
      ],
    };
    const index = buildPaletteIndex([withTabs], projects, { "/code/raccoon": [workspace] }, harnesses);
    expect(index.tabs).toHaveLength(2);
    expect(index.tabs?.map((tab) => tab.primary)).toEqual([
      "api-fix › Review the card layout",
      "api-fix › Audit permissions",
    ]);

    const hits = searchPaletteIndex(index, "card layout");
    expect(hits.sessions).toHaveLength(0);
    expect(hits.tabs).toHaveLength(1);
    expect(hits.tabs[0].item).toMatchObject({ sessionId: "api-fix", tabId: "tab-codex", tabTitle: "Review the card layout" });

    // Searching only the parent session's title returns the session row without duplicating its child tabs.
    const bySession = searchPaletteIndex(index, "api-fix");
    expect(bySession.sessions.map((match) => match.item.sessionId)).toEqual(["api-fix"]);
    expect(bySession.tabs).toHaveLength(0);

    // Combining session title + agent finds that specific tab ("api-fix › Codex").
    const bySessionAndAgent = searchPaletteIndex(index, "api-fix codex");
    expect(bySessionAndAgent.tabs.map((match) => match.item.tabId)).toEqual(["tab-codex"]);
  });
});

describe("smart palette input", () => {
  it("parses GitHub issue and pull request URLs plus shorthand numbers", () => {
    expect(parseSmartInput("https://github.com/terminalx-ai/raccoon/issues/46")).toMatchObject({
      kind: "github",
      type: "issue",
      number: 46,
      owner: "terminalx-ai",
      repo: "raccoon",
    });
    expect(parseSmartInput("https://github.com/terminalx-ai/raccoon/pull/51/files")).toMatchObject({ kind: "github", type: "pull", number: 51 });
    expect(parseSmartInput("#123")).toEqual({ kind: "github", type: "issue", number: 123, owner: null, repo: null, url: null });
  });

  it("parses absolute filesystem paths without mistaking ordinary searches for paths", () => {
    expect(parseSmartInput("/code/raccoon/")).toEqual({ kind: "path", path: "/code/raccoon" });
    expect(parseSmartInput("file:///code/raccoon%20next")).toEqual({ kind: "path", path: "/code/raccoon next" });
    expect(parseSmartInput("raccoon")).toBeNull();
  });
});

describe("palette keyboard navigation", () => {
  it("loops with arrows and supports Home and End", () => {
    expect(movePaletteSelection(-1, 3, "ArrowDown")).toBe(0);
    expect(movePaletteSelection(2, 3, "ArrowDown")).toBe(0);
    expect(movePaletteSelection(0, 3, "ArrowUp")).toBe(2);
    expect(movePaletteSelection(1, 3, "Home")).toBe(0);
    expect(movePaletteSelection(1, 3, "End")).toBe(2);
    expect(movePaletteSelection(0, 0, "ArrowDown")).toBe(-1);
  });
});

describe("sessions on paired machines in the palette", () => {
  const remote = { key: "machine:m1:p1:r1", title: "Tidy the build", projectKey: "machine:m1:p1", projectName: "api", machineName: "Studio", branch: "chore/build", worktreeName: null, modified: "2026-09-04T00:00:00Z", archived: false, tabs: [{ tabId: "rt", title: "Speed it up", harness: "codex", status: "idle" as const }] };

  it("names the machine in the second line, and finds each by title, branch or machine", () => {
    const rows = buildMachinePaletteSessions([remote], harnesses);
    expect(rows.map((item) => [item.primary, item.secondary, item.machineKey, item.cloudKey])).toEqual([["Tidy the build", "api · chore/build · Studio · Codex", remote.key, undefined]]);
    const index = withCloudSessions(buildPaletteIndex(sessions, projects, {}, harnesses), rows, buildMachinePaletteSessionTabs([remote], harnesses));
    for (const query of ["tidy", "chore/build", "studio"]) expect(searchPaletteIndex(index, query).sessions[0]?.item.machineKey, query).toBe(remote.key);
    expect(searchPaletteIndex(index, "speed it up").tabs?.[0]?.item).toMatchObject({ machineKey: remote.key, tabId: "rt" });
  });

  it("leaves archived ones out, and the index as it was with none", () => {
    expect(buildMachinePaletteSessions([{ ...remote, archived: true }], harnesses)).toEqual([]);
    expect(buildMachinePaletteSessionTabs([{ ...remote, archived: true }], harnesses)).toEqual([]);
    const index = buildPaletteIndex(sessions, projects, {}, harnesses);
    expect(withCloudSessions(index, buildMachinePaletteSessions([], harnesses), [])).toBe(index);
  });
});

describe("cloud projects in the palette (PRO-23)", () => {
  const cloud = buildCloudPaletteProjects([
    { key: "cloud:org-a:github.com/acme/api", fullName: "acme/api", identity: "github.com/acme/api", blank: false, orgName: "Acme", workspaces: [{ name: "fix-login", lastActivity: 50 }] },
    { key: "cloud:org-b:blank/notes", fullName: "notes", identity: "blank/notes", blank: true, orgName: "Beta", workspaces: [] },
  ]);

  it("says which organization each one is in, and finds it by repository, organization or workspace", () => {
    expect(cloud.map((item) => [item.primary, item.secondary, item.cloudKey])).toEqual([
      ["acme/api", "Acme cloud · github.com/acme/api", "cloud:org-a:github.com/acme/api"],
      ["notes", "Beta cloud · no repository", "cloud:org-b:blank/notes"],
    ]);
    const index = withCloudProjects({ sessions: [], workspaces: [], projects: [] }, cloud);
    const found = (query: string) => searchPaletteIndex(index, query).projects.map((match) => match.item.cloudKey);
    expect(found("beta")).toEqual(["cloud:org-b:blank/notes"]);
    expect(found("github.com/acme")).toEqual(["cloud:org-a:github.com/acme/api"]);
    expect(found("fix-login")).toEqual(["cloud:org-a:github.com/acme/api"]);
  });

  it("marks local projects Local beside cloud ones, and leaves a local-only index as it was", () => {
    const local = buildPaletteIndex([], projects, {}, []);
    expect(withCloudProjects(local, [])).toBe(local);
    const mixed = withCloudProjects(local, cloud);
    expect(mixed.projects.filter((item) => item.project).map((item) => item.secondary)).toEqual(local.projects.map((item) => `Local · ${item.secondary}`));
    expect(searchPaletteIndex(mixed, "local").projects.every((match) => !!match.item.project)).toBe(true);
  });
});

describe("palette tabs and scopes (design 07.05)", () => {
  it("draws the five tabs in order", () => {
    expect(PALETTE_TABS.map((tab) => tab.label)).toEqual(["All", "Sessions", "Projects", "Actions", "Settings"]);
  });

  it("shows the cloud sessions under the Sessions tab, every other scope under its own", () => {
    expect(paletteTabOf("cloud")).toBe("sessions");
    for (const tab of PALETTE_TABS) expect(paletteTabOf(tab.id)).toBe(tab.id);
  });

  it("keeps each scope's groups, and every group in All", () => {
    const groups = ["smart", "sessions", "workspaces", "projects", "files", "session-actions", "commands", "settings", "settings-pages", "settings-projects"];
    expect(groups.filter((group) => paletteScopeShows("all", group))).toEqual(groups);
    expect(groups.filter((group) => paletteScopeShows("sessions", group))).toEqual(["sessions"]);
    expect(groups.filter((group) => paletteScopeShows("cloud", group))).toEqual(["sessions"]);
    expect(groups.filter((group) => paletteScopeShows("projects", group))).toEqual(["workspaces", "projects"]);
    expect(groups.filter((group) => paletteScopeShows("actions", group))).toEqual(["session-actions", "commands"]);
    expect(groups.filter((group) => paletteScopeShows("settings", group))).toEqual(["settings", "settings-pages", "settings-projects"]);
  });

  it("says what each scope searches", () => {
    expect(palettePlaceholder("settings")).toBe("Search settings…");
    expect(palettePlaceholder("cloud")).toBe("Search cloud sessions…");
    expect(palettePlaceholder("actions")).toBe("Search actions…");
    expect(palettePlaceholder("all")).toBe("Search sessions, workspaces, projects, files, settings and commands…");
    expect(new Set(PALETTE_TABS.map((tab) => palettePlaceholder(tab.id))).size).toBe(PALETTE_TABS.length);
  });
});

describe("Tab moves round the tab strip (design 07.04)", () => {
  it("steps forward and back, wrapping at both ends", () => {
    expect(stepPaletteTab("all", 1)).toBe("sessions");
    expect(stepPaletteTab("settings", 1)).toBe("all");
    expect(stepPaletteTab("all", -1)).toBe("settings");
    expect(stepPaletteTab("actions", -1)).toBe("projects");
  });
});

describe("the Actions order (design 07.04)", () => {
  it("puts the named actions first in that order, then the rest as they were", () => {
    const items = ["about", "updates", "new-session", "zoom", "add-project"].map((id, index) => ({ id, recentAt: index }));
    const ordered = orderPaletteItems(items, ["new-session", "missing", "add-project"]);
    expect(ordered.map((item) => item.id)).toEqual(["new-session", "add-project", "about", "updates", "zoom"]);
    expect(ordered.map((item) => item.recentAt)).toEqual([5, 4, 3, 2, 1]);
  });
});

describe("Move to section choices (design 07.13, 07.14)", () => {
  const sections = [
    { id: "release", name: "Release 0.9", emoji: "🚀", sessions: ["a"] },
    { id: "bugs", name: "Bugs", emoji: "🐛", sessions: ["b", "gone"] },
    { id: "later", name: "Later", sessions: [] },
  ];
  const listed = (id: string) => id !== "gone";

  it("lists every section with its listed sessions and marks the one the session is in", () => {
    const { choices, current, createName } = sectionChoices(sections, ["b"], "", listed);
    expect(choices.map((choice) => [choice.section.name, choice.count, choice.current])).toEqual([["Release 0.9", 1, false], ["Bugs", 1, true], ["Later", 0, false]]);
    expect(current?.id).toBe("bugs");
    expect(createName).toBeNull();
  });

  it("marks no section when the sessions are in different ones, or in none", () => {
    expect(sectionChoices(sections, ["a", "b"], "", listed).current).toBeNull();
    expect(sectionChoices(sections, ["c"], "", listed).current).toBeNull();
    expect(sectionChoices(sections, [], "", listed).current).toBeNull();
  });

  it("narrows by name whatever the case, and offers what is typed as a new section", () => {
    const found = sectionChoices(sections, ["b"], "LAT", listed);
    expect(found.choices.map((choice) => choice.section.name)).toEqual(["Later"]);
    expect(found.choices[0].nameRanges).toEqual([{ start: 0, end: 3 }]);
    expect(found.createName).toBe("LAT");
    const none = sectionChoices(sections, ["b"], "  docs   site ", listed);
    expect(none.choices).toEqual([]);
    expect(none.createName).toBe("docs site");
  });

  it("does not offer a second section of a name that is taken", () => {
    expect(sectionChoices(sections, ["a"], "bugs", listed).createName).toBeNull();
  });

  it("matches tabs consistently with pre-tokenized search and hand-crafted tab items without ownNormalized", () => {
    const manualTab = {
      id: "session-tab:s1:t1",
      group: "session-tabs" as const,
      sessionId: "s1",
      tabId: "t1",
      sessionTitle: "Feature work",
      tabTitle: "Audit hooks",
      harness: "claude",
      harnessName: "Claude Code",
      model: "sonnet",
      status: "idle" as const,
      modified: "2026-11-10T10:00:00Z",
      projectPath: "/code/app",
      primary: "Feature work › Audit hooks",
      secondary: "Claude Code · sonnet · app",
      recentAt: Date.parse("2026-11-10T10:00:00Z"),
      searchFields: [
        { text: "Audit hooks", normalized: "audit hooks", target: "keywords" as const, weight: -8 },
        { text: "Feature work › Audit hooks", normalized: "feature work › audit hooks", target: "primary" as const, weight: 0 },
        { text: "Claude Code · sonnet · app", normalized: "claude code · sonnet · app", target: "secondary" as const, weight: 18 },
      ],
    };
    const index = { sessions: [], tabs: [manualTab], workspaces: [], projects: [] };
    // Matches when a token matches the tab's own title or model, and excludes session-only matches.
    expect(searchPaletteIndex(index, "audit sonnet").tabs.map((m) => m.item.tabId)).toEqual(["t1"]);
    expect(searchPaletteIndex(index, "feature work").tabs).toEqual([]);
  });
});
