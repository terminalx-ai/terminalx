#!/usr/bin/env node
// Right Panel & Workbench Panes parity regression suite in real WebKit (Dark & Light):
// - "Changes" tab label (zero duplicate "Review" tab pill beside "Review ▾" menu)
// - 0px hover shift on FileList/ReviewFileList rows (invisible overlay at rest, click-through scrim)
// - 0px hover shift on inactive WorkspaceTabStrip tabs
// - Narrow 300px RightPanel toolbar & zero horizontal content overflow + pinned + button
// - CombinedDiffView single collapsed sticky header + on-demand Jump strip
// - Side Question tab wired to session context snapshot + asking + Insert into chat
// - SplitPaneTree active with slim workspace tab strip keeping sibling tabs 1 click away
// - Artifacts tab Session | Team segmented toggle when local session + org coexist
// - First-class multi-tab right-panel Terminals (#1829) launched from + hub
// - FileTreeView 26px density + 0px hover shift quick attach/copy scrim overlay
// - BrowserPanel StartPage live localhost dev-server chips + artifact:// launch from + hub
// - RightPanelPluginsTab inline installed skills/plugins/MCP list with status pills
// - SwarmBoardView at 420px (roving arrow-key tabs, zero horizontal overflow)
//
// Usage:
//   pnpm build && node scripts/webkit/right-panel-parity.mjs

import { launch, open, openRightPanelTab, pressSplit, report, serve, sidebar } from "./harness.mjs";

function setup({ mode, panelWidth }) {
  // Playwright initScript runs inside sandboxed artifact:// iframes too; skip non-top frames so opaque-origin localStorage never throws.
  if (window.top !== window) return;
  localStorage.setItem("raccoon.mode", mode);
  localStorage.setItem(
    "raccoon.prefs",
    JSON.stringify({
      sidebarOpen: true,
      sidebarWidth: 268,
      sidebarLayout: "simple",
      panelOpen: true,
      panelWidth,
      panelTerminalOpen: false,
      tabStrip: true,
      animations: false,
    }),
  );

  const now = Date.now();
  const at = (mins) => new Date(now - mins * 60_000).toISOString();
  const cwd = "/repos/terminalx/.raccoon/worktrees/right-parity";
  const branch = "raccoon/right-panel-parity";

  const makeTab = (id, title) => ({
    id,
    title,
    titlePinned: true,
    harness: "claude",
    model: "claude-opus-5-5",
    permissionMode: "default",
    status: "idle",
    created: at(10),
    modified: at(1),
  });

  const session = {
    id: "s-rp",
    title: "Right panel parity",
    projectPath: "/repos/terminalx",
    cwd,
    worktreeName: "right-parity",
    branch,
    worktreeRemoved: false,
    created: at(30),
    modified: at(1),
    lastMessageAt: at(1),
    hasMessages: true,
    archived: false,
    pinned: false,
    activeTab: "t-main",
    tabs: [
      makeTab("t-main", "Primary agent thread"),
      makeTab("t-peer", "Secondary sibling tab for hover check"),
    ],
  };

  const files = [
    { path: "src/components/layout/RightPanel.tsx", status: "modified", additions: 42, deletions: 12, blobHash: "h1" },
    { path: "src/components/changes/CombinedDiffView.tsx", status: "modified", additions: 28, deletions: 9, blobHash: "h2" },
    { path: "src/components/changes/FileList.tsx", status: "added", additions: 19, deletions: 0, blobHash: "h3" },
  ];

  const events = [
    {
      id: "ev-1",
      sessionId: "s-rp",
      tabId: "t-main",
      harness: "claude",
      seq: 1,
      ts: at(5),
      payload: { type: "user_message", text: "Stabilize right panel hover geometry and wire Side question.", queued: false },
    },
    {
      id: "ev-1a",
      sessionId: "s-rp",
      tabId: "t-main",
      harness: "claude",
      seq: 2,
      ts: at(5),
      payload: { type: "turn_started" },
    },
    {
      id: "ev-1b",
      sessionId: "s-rp",
      tabId: "t-main",
      harness: "claude",
      seq: 3,
      ts: at(5),
      payload: { type: "goal_updated", goal: { objective: "Keep right panel narrow-width layout clean", status: "active", tokenBudget: 50000, tokensUsed: 12000 } },
    },
    {
      id: "ev-1c",
      sessionId: "s-rp",
      tabId: "t-main",
      harness: "claude",
      seq: 4,
      ts: at(4),
      payload: {
        type: "file_edits",
        callId: "c-edit-rp",
        edits: [
          { path: `${cwd}/src/components/layout/RightPanel.tsx`, kind: "update", oldText: "export const oldVal = 1;", newText: "export const newVal = 2;" },
          { path: `${cwd}/src/components/changes/CombinedDiffView.tsx`, kind: "update", oldText: "export const oldVal = 1;", newText: "export const newVal = 2;" },
        ],
      },
    },
    {
      id: "ev-2",
      sessionId: "s-rp",
      tabId: "t-main",
      harness: "claude",
      seq: 5,
      ts: at(4),
      payload: { type: "assistant_text", text: "Renamed Changes tab, collapsed CombinedDiffView header, and wired Side question snapshot." },
    },
    {
      id: "ev-3",
      sessionId: "s-rp",
      tabId: "t-main",
      harness: "claude",
      seq: 6,
      ts: at(4),
      payload: { type: "turn_checkpoint", seq: 1, base: "b".repeat(40), head: "head" },
    },
    {
      id: "ev-4",
      sessionId: "s-rp",
      tabId: "t-main",
      harness: "claude",
      seq: 7,
      ts: at(4),
      payload: { type: "turn_completed", status: "completed", authFailed: false, durationMs: 12000 },
    },
  ];

  const shells = [
    { id: "s-rp:dock-1", sessionId: "s-rp", title: "Terminal 1", cwd, exited: false, created: at(3), docked: true },
    { id: "s-rp:dock-2", sessionId: "s-rp", title: "Terminal 2", cwd, exited: false, created: at(2), docked: true },
  ];

  const swarmSnapshot = {
    swarmId: "swarm-rp",
    title: "Right Panel Parity Swarm",
    goal: "Verify RightPanel parity at 420px",
    rootDir: cwd,
    createdAt: at(10),
    updatedAt: at(1),
    workers: [
      { id: "w-1", name: "right-engineer", role: "Right Panel", model: "gemini", desiredModel: "gemini", appliedModel: "gemini", state: "working", wakeMode: "mentions", ownedSlice: "RightPanel & Panes", workspaceMode: "share", machineTarget: { kind: "local", hostId: "local" }, lastReadSeq: 2, lastNudgedSeq: 2, lastPostSeq: 2, sessionId: "s-rp", tabId: "t-worker-1" },
      { id: "w-2", name: "verifier", role: "QA", model: "gemini", desiredModel: "gemini", appliedModel: "gemini", state: "waiting", wakeMode: "mentions", ownedSlice: "WebKit regression checks", workspaceMode: "inherit", machineTarget: { kind: "local", hostId: "local" }, lastReadSeq: 2, lastNudgedSeq: 1, lastPostSeq: 1, sessionId: "s-rp", tabId: "t-worker-2" },
    ],
    messages: [
      { seq: 1, sender: "coordinator", text: "@right-engineer verify right panel parity", createdAt: at(4), mentions: ["right-engineer"], channelMentions: [], threadId: "t1" },
      { seq: 2, sender: "right-engineer", text: "@verifier ready for checks", createdAt: at(1), mentions: ["verifier"], channelMentions: [], threadId: "t1" },
    ],
    tasks: [],
    threads: [{ id: "t1", title: "Parity", goal: "All checks green", status: "active", createdAt: at(10) }],
    lastReadSeq: 2,
    overview: {
      revision: 1,
      source: "coordinator",
      updatedAt: at(1),
      overview: {
        version: 1,
        goal: { title: "Right Panel Parity", line: "Verify 420px roving tabs and zero overflow." },
        tasks: [{ id: "t-1", title: "Track C Right Panel", owners: ["right-engineer"], state: "active", progress: { done: 3, total: 3 } }],
        threads: [{ id: "th-1", title: "Track C", goal: "Dark & Light", tasks: ["t-1"] }],
      },
    },
    hostStats: { adapter: "claude-stdio", model: "claude-opus-5-5", modelProvider: "claude", busy: false, toolEvents: 4, toolFailures: 0, errors: [] },
  };

  const a = window.__PW_STUB__.answers;
  Object.assign(a, {
    list_projects: { projects: [{ path: "/repos/terminalx", name: "terminalx", kind: "git" }], lastSelected: "/repos/terminalx" },
    list_sessions: [session],
    list_workspaces: [
      { path: cwd, name: "right-parity", branch, head: "abc123", isMain: false, managed: true, uncommitted: 3, additions: 89, deletions: 21, unpushed: 0, ahead: 2, behind: 0 },
    ],
    load_tab_events: () => events,
    tab_pane: null,
    pane_agents: [],
    pty_shells: () => shells,
    pty_spawn: null,
    pty_detach_all: null,
    pty_detach: null,
    pty_ack: null,
    pty_resize: null,
    pty_attach_sized: ({ channel }) => {
      const bytes = new TextEncoder().encode("shell ready\r\n$ ");
      const frame = new Uint8Array(bytes.length + 4);
      frame.set(bytes, 4);
      channel.onmessage(frame.buffer);
    },
    browser_pages: [],
    set_active_tab: null,
    work_status: { isRepo: true, dirty: true, branch, defaultBranch: "main", ahead: 2, behind: 0, aheadOfBase: 2, head: "abc123", upstream: `origin/${branch}` },
    branch_overview: { branch, base: "origin/main", onBase: false, ahead: 2, behind: 0, commits: [], baseCommits: [], contributors: [], baseContributors: [], upstream: `origin/${branch}`, unpushed: 0, unpulled: 0, incoming: [], dirty: true, changed: 3, hasRemote: true, merge: { state: "clean", conflicted: [] } },
    review_range: () => ({ target: "origin/main", base: "b".repeat(40), head: "head" }),
    changes_between: () => files,
    working_changes: () => ["head", files],
    turn_checkpoint: () => ({
      sessionId: "s-rp",
      tabId: "t-main",
      seq: 1,
      base: "b".repeat(40),
      head: "head",
      files,
      reviewed: false,
      undone: false,
      restored: false,
    }),
    file_contents_at: ({ path }) => ({
      before: `// ${path}\nexport const oldVal = 1;\n`,
      after: `// ${path}\nexport const newVal = 2;\nexport const extra = 3;\n`,
    }),
    list_branches: [{ name: "main", current: false, remote: false }, { name: "origin/main", current: false, remote: true }],
    unfinished_merge: null,
    gh_available: true,
    gh_connection_status: { state: "connected", details: null },
    git_has_remote: true,
    pr_associations: [],
    pr_list: [],
    local_artifacts_list: () => [
      { slug: "bench", title: "Benchmark Report", kind: "markdown", latestVersion: 1, updatedAt: at(2) },
    ],
    local_artifact_content: () => ({ kind: "markdown", text: "# Benchmark\n\nAll green." }),
    // Provide a signed-in org with team.artifacts.v1 so Artifacts shows both Session and Team scopes.
    account_status: {
      state: "signed-in",
      signedIn: true,
      identity: { email: "dev@terminalx.ai", name: "Dev" },
      context: { account: "dev@terminalx.ai", organizationId: "org-1" },
      organizations: [{ id: "org-1", name: "TerminalX", slug: "terminalx", role: "owner" }],
      phase2Readiness: { "org-1": ["team.artifacts.v1"] },
    },
    team_artifacts_list: () => [],
    list_dir: ({ rel }) =>
      rel
        ? []
        : [
            { path: "src", name: "src", isDir: true },
            { path: "README.md", name: "README.md", isDir: false },
            { path: "package.json", name: "package.json", isDir: false },
          ],
    list_files: () => ({ paths: ["README.md", "package.json", "src/App.tsx"], truncated: false }),
    port_forwarding_check_local_port: ({ port }) => port === 5173,
    list_remote_dev_proxies: () => [],
    list_skills: () => [
      {
        name: "ui-design-audit",
        description: "Check the type scale and hover geometry for layout shifts.",
        dirPath: "/skills/ui-design-audit",
        skillFilePath: "/skills/ui-design-audit/SKILL.md",
        source: "plugin",
        sourceLabel: "Plugin",
        roots: ["/skills"],
        agents: ["claude", "codex"],
        updatedAt: at(20),
        hasExecutables: false,
      },
    ],
    mcp_servers: () => ({
      servers: [
        {
          key: "local/github",
          name: "github",
          target: "https://api.githubcopilot.com/mcp/",
          auth: "bearer",
          headerNames: [],
          agents: { claudeCode: true, codex: true },
          sharedBy: null,
          off: false,
          shadowed: false,
          offer: null,
          clash: false,
          hasSecret: true,
          clientId: null,
        },
      ],
      callbackUrl: "",
      problems: [],
    }),
    swarm_list: () => [{ swarmId: swarmSnapshot.swarmId, title: swarmSnapshot.title, goal: swarmSnapshot.goal, workerCount: 2, activeWorkerCount: 1, updatedAt: swarmSnapshot.updatedAt }],
    swarm_get: () => swarmSnapshot,
    swarm_get_snapshot: () => swarmSnapshot,
    swarm_get_overview: () => swarmSnapshot.overview,
    swarm_host_stats: () => swarmSnapshot.hostStats,
    swarm_create: () => swarmSnapshot,
  });
}

const server = await serve();
const browser = await launch();
let failed = 0;

try {
  for (const mode of ["dark", "light"]) {
    const page = await open(
      browser,
      server.url,
      { cloud: false, localProjects: 1 },
      { width: 1440, height: 900 },
      { extra: `(${setup})(${JSON.stringify({ mode, panelWidth: 420 })});`, colorScheme: mode },
    );
    page.setDefaultTimeout(30_000);
    const errors = [];
    page.on("pageerror", (err) => {
      // Playwright injects tauri-stub.js into opaque-origin sandboxed artifact:// iframes where storage throws SecurityError
      // (in WebKit's words, or Chromium's).
      if (err.message === "The operation is insecure." || /The document is sandboxed and lacks the 'allow-same-origin' flag/.test(err.message)) return;
      errors.push(err.message);
    });

    await sidebar(page);
    await page.locator('[data-testid="conversation-list"]').getByRole("button", { name: /Right panel parity/ }).first().click();
    await page.locator("[data-right-panel]").waitFor();

    // 1. Verify vertical Overview Hub action list + live sections + default collapsed 40px bottom terminal dock (unclipped at 300px too!), then open Changes tab.
    // With zero tabs open the launcher is already on screen, so the header shows no lone +.
    const zeroTabPlus = await page.evaluate(() => ({
      tabs: document.querySelectorAll('[data-right-panel] [role="tablist"] [role="tab"]').length,
      plus: document.querySelectorAll('[data-testid="right-panel-new-tab"]').length,
    }));
    if ((await page.getByTestId("hub-open-changes").count()) === 0) {
      await page.getByTestId("right-panel-new-tab").click();
    }
    await page.getByTestId("hub-section-modified-files").waitFor();
    const hubStripMetrics = await page.evaluate(() => {
      const list = document.querySelector('[data-testid="hub-action-list"]');
      const hub = document.querySelector('[data-testid="right-panel-new-tab-hub"]');
      const dock = document.querySelector('[data-testid="panel-terminal"]');
      const dockToggle = dock?.querySelector('button[aria-expanded]');
      const dockHide = dock?.querySelector('[data-testid="terminal-dock-hide"]');
      const listRect = list?.getBoundingClientRect();
      const dockRect = dock?.getBoundingClientRect();
      // What this session has is listed under its own heading, with its rows; a heading over nothing is not drawn.
      const sections = Object.fromEntries([...(hub?.querySelectorAll('[data-testid^="hub-section-"]') ?? [])]
        .map((section) => [section.dataset.testid.replace("hub-section-", ""), [...section.children].slice(1).some((rows) => rows.textContent.trim())]));
      return {
        listH: Math.round(listRect?.height ?? 0),
        listOverflow: list ? list.scrollWidth > list.clientWidth + 1 : true,
        hubOverflow: hub ? hub.scrollWidth > hub.clientWidth + 1 : true,
        sections,
        nativeControls: hub ? hub.querySelectorAll('select, input[type="checkbox"]').length : 1,
        dockVisible: !!dock && (dockRect?.height ?? 0) > 0,
        dockCollapsed: dockToggle?.getAttribute("aria-expanded") === "false" && (dockRect?.height ?? 999) <= 44,
        hasDockHide: !!dockHide,
      };
    });
    // Also verify narrow 300px Overview + bottom dock ("Device" tab unclipped inside tablist).
    await page.evaluate(() => {
      document.documentElement.style.setProperty("--panel-w", "300px");
    });
    await page.waitForTimeout(80);
    const narrowOverview300 = await page.evaluate(() => {
      const hub = document.querySelector('[data-testid="right-panel-new-tab-hub"]');
      const dock = document.querySelector('[data-testid="panel-terminal"]');
      const hideBtn = dock?.querySelector('[data-testid="terminal-dock-hide"]');
      const dockBox = dock?.getBoundingClientRect();
      const hideBox = hideBtn?.getBoundingClientRect();
      return {
        hubOverflow: hub ? hub.scrollWidth > hub.clientWidth + 1 : true,
        dockFits:
          !!dockBox &&
          !!hideBox &&
          dock.scrollWidth <= dock.clientWidth + 1 &&
          hideBox.right <= dockBox.right + 1 &&
          hideBox.width > 0,
      };
    });
    await page.evaluate(() => {
      document.documentElement.style.setProperty("--panel-w", "420px");
    });
    await page.waitForTimeout(80);
    const hubChangesText = (await page.getByTestId("hub-open-changes").textContent()) ?? "";
    await page.getByTestId("hub-open-changes").click();
    await page.mouse.move(0, 0);
    const changesTab = page.getByTestId("panel-core-tab-changes");
    await changesTab.waitFor();
    const changesTabText = (await changesTab.textContent()) ?? "";
    const rightPanelFileBtn = page.locator("[data-right-panel]").getByRole("button", { name: /^Modified\b.*RightPanel\.tsx/ });
    await rightPanelFileBtn.waitFor();

    // 2. Measure 0px hover shift on Changes file row + invisible scrim at rest.
    const fileRowMetrics = await page.evaluate(() => {
      const btn = [...document.querySelectorAll('[data-right-panel] button')].find((el) =>
        el.textContent?.includes("RightPanel.tsx"),
      );
      const row = btn?.closest("div.group");
      const stats = btn?.querySelector("span.tabular-nums");
      const overlay = row?.querySelector("[data-file-row-actions]");
      return {
        rowH: row?.getBoundingClientRect().height ?? 0,
        statsX: stats?.getBoundingClientRect().left ?? 0,
        overlayVis: overlay ? getComputedStyle(overlay).visibility : null,
        overlayPE: overlay ? getComputedStyle(overlay).pointerEvents : null,
      };
    });
    await rightPanelFileBtn.hover();
    await page.waitForTimeout(100);
    const fileRowHovered = await page.evaluate(() => {
      const btn = [...document.querySelectorAll('[data-right-panel] button')].find((el) =>
        el.textContent?.includes("RightPanel.tsx"),
      );
      const row = btn?.closest("div.group");
      const stats = btn?.querySelector("span.tabular-nums");
      const overlay = row?.querySelector("[data-file-row-actions]");
      return {
        rowH: row?.getBoundingClientRect().height ?? 0,
        statsX: stats?.getBoundingClientRect().left ?? 0,
        overlayVis: overlay ? getComputedStyle(overlay).visibility : null,
        overlayPE: overlay ? getComputedStyle(overlay).pointerEvents : null,
      };
    });

    // 3. Measure 0px hover shift on an inactive tab of the panel's own row (the centre strip is gone since 3a43c2eda).
    await openRightPanelTab(page, "files");
    await openRightPanelTab(page, "changes");
    await page.mouse.move(0, 0);
    const inactiveTabBefore = await page.evaluate(() => {
      const tab = document.querySelector('[data-right-panel] [role="tab"][data-testid^="panel-core-tab-"][aria-selected="false"]');
      const title = tab?.querySelector("span.truncate");
      return {
        tabW: tab?.getBoundingClientRect().width ?? 0,
        titleW: title?.getBoundingClientRect().width ?? 0,
        titleX: title?.getBoundingClientRect().left ?? 0,
      };
    });
    await page.locator('[data-right-panel] [role="tab"][data-testid^="panel-core-tab-"][aria-selected="false"]').first().hover();
    await page.waitForTimeout(100);
    const inactiveTabAfter = await page.evaluate(() => {
      const tab = document.querySelector('[data-right-panel] [role="tab"][data-testid^="panel-core-tab-"][aria-selected="false"]');
      const title = tab?.querySelector("span.truncate");
      return {
        tabW: tab?.getBoundingClientRect().width ?? 0,
        titleW: title?.getBoundingClientRect().width ?? 0,
        titleX: title?.getBoundingClientRect().left ?? 0,
      };
    });

    // 4. CombinedDiffView single collapsed sticky header + on-demand Jump strip.
    await page.getByRole("button", { name: "Changes view", exact: true }).click(); await page.getByRole("menuitemradio", { name: "Every diff, one after another" }).click();
    await page.getByTestId("combined-sticky-header").waitFor();
    const jumpHiddenAtRest = (await page.getByTestId("combined-diff-file-list").count()) === 0;
    await page.getByTestId("combined-view-options").click(); await page.getByTestId("combined-jump-toggle").click();
    const jumpVisibleOnDemand = (await page.getByTestId("combined-diff-file-list").count()) === 1;
    await page.getByRole("button", { name: "Back to the file list", exact: true }).click();

    // 5. Narrow 300px RightPanel: zero content overflow & pinned + button.
    await page.evaluate(() => {
      document.documentElement.style.setProperty("--panel-w", "300px");
    });
    await page.waitForTimeout(100);
    const narrow300 = await page.evaluate(() => {
      const panel = document.querySelector("[data-right-panel]");
      const sheet = document.querySelector("[data-right-panel-sheet]");
      const plus = document.querySelector('[data-testid="right-panel-new-tab"]');
      const pBox = panel?.getBoundingClientRect();
      const plusBox = plus?.getBoundingClientRect();
      return {
        panelOverflow: panel ? panel.scrollWidth > panel.clientWidth + 1 : true,
        sheetOverflow: sheet ? sheet.scrollWidth > sheet.clientWidth + 1 : true,
        plusInside: !!pBox && !!plusBox && plusBox.right <= pBox.right + 1 && plusBox.width > 0,
      };
    });
    await page.evaluate(() => {
      document.documentElement.style.setProperty("--panel-w", "420px");
    });

    // 6. Side Question tab: snapshot toggle + ask + assistant reply + Insert into chat.
    await page.getByTestId("right-panel-new-tab").click();
    await page.getByTestId("hub-open-side-question").click();
    await page.getByTestId("side-question-snapshot-toggle").waitFor();
    await page.getByTestId("side-question-snapshot-toggle").click();
    const snapText = (await page.getByTestId("side-question-snapshot-preview").textContent()) ?? "";
    await page.getByTestId("side-question-input").fill("What changed in the right panel?");
    await page.getByTestId("side-question-submit").click();
    await page.getByTestId("side-question-msg-assistant").waitFor();
    const hasInsertBtn = (await page.getByRole("button", { name: "Insert into chat" }).count()) === 1;

    // 7. The two-way workbench draws two panes; the slim strip above them went with the centre strip (3a43c2eda).
    await pressSplit(page, "split-preset-2way");
    const splitPanes = page.locator('main [data-testid^="split-pane-header-"]');
    await splitPanes.nth(1).waitFor();
    const splitPaneCount = await splitPanes.count();
    await pressSplit(page, "split-exit-layout");

    // 8. Artifacts tab Session | Team toggle when local session + org coexist.
    await page.getByTestId("right-panel-new-tab").click();
    await page.getByTestId("hub-overflow-menu").click();
    await page.getByTestId("hub-menu-artifacts").click();
    await page.getByTestId("artifacts-scope-header").waitFor();
    const hasSessionTeam =
      (await page.getByRole("radio", { name: "Session" }).count()) === 1 &&
      (await page.getByRole("radio", { name: "Team" }).count()) === 1;

    // 9. Multi-tab right-panel Terminal tabs launched from + hub (#1829).
    await page.getByTestId("right-panel-new-tab").click();
    await page.getByTestId("hub-open-terminal").click();
    await page.locator('[data-testid^="panel-terminal-tab-"]').first().waitFor();
    await page.getByTestId("right-panel-new-tab").click();
    await page.getByTestId("hub-open-terminal").click();
    const terminalTabCount = await page.locator('[data-testid^="panel-terminal-tab-"]:not([data-testid^="panel-terminal-tab-close-"])').count();
    const terminalViewCount = await page.locator('[data-testid^="panel-terminal-view-"]').count();

    // 10. FileTreeView 26px row density + 0px hover shift + click-through hover quick actions.
    await page.getByTestId("right-panel-new-tab").click();
    await page.getByTestId("hub-open-files").click();
    await page.mouse.move(0, 0);
    const treeItem = page.locator('[data-right-panel] [role="treeitem"][data-path="README.md"]');
    await treeItem.waitFor();
    const treeRest = await treeItem.evaluate((el) => {
      const name = el.querySelector("span.truncate");
      const overlay = el.querySelector("[data-file-tree-row-actions]");
      return {
        h: Math.round(el.getBoundingClientRect().height),
        nameX: name?.getBoundingClientRect().left ?? 0,
        overlayVis: overlay ? getComputedStyle(overlay).visibility : null,
        overlayPE: overlay ? getComputedStyle(overlay).pointerEvents : null,
        actionCount: el.querySelectorAll("button").length,
      };
    });
    await treeItem.hover();
    await page.waitForTimeout(100);
    const treeHover = await treeItem.evaluate((el) => {
      const name = el.querySelector("span.truncate");
      const overlay = el.querySelector("[data-file-tree-row-actions]");
      return {
        h: Math.round(el.getBoundingClientRect().height),
        nameX: name?.getBoundingClientRect().left ?? 0,
        overlayVis: overlay ? getComputedStyle(overlay).visibility : null,
        overlayPE: overlay ? getComputedStyle(overlay).pointerEvents : null,
      };
    });

    // 11. BrowserPanel StartPage live localhost port chip + artifact:// launch from + hub.
    await page.getByTestId("right-panel-new-tab").click();
    await page.getByTestId("hub-open-browser").click();
    await page.getByTestId("browser-live-ports").waitFor();
    const liveViteChip = page.getByTestId("browser-port-chip-5173");
    const livePortDetected = (await liveViteChip.getAttribute("data-live")) === "true";

    await page.getByTestId("right-panel-new-tab").click();
    await page.getByTestId("hub-search-input").fill("artifact://s-rp/demo.html");
    await page.getByTestId("hub-search-input").press("Enter");
    await page.locator('[data-testid="panel-browser"] [role="tab"]').first().waitFor();
    const browserTabCount = await page.locator('[data-testid="panel-browser"] [role="tab"]').count();

    // 12. RightPanelPluginsTab inline installed skills/plugins & MCP servers list, a row of the + hub.
    await page.getByTestId("right-panel-new-tab").click();
    await page.getByTestId("hub-open-plugins").click();
    const pluginsInstalled = page.getByTestId("hub-plugins-installed");
    await pluginsInstalled.waitFor();
    await page.getByTestId("hub-plugin-item").first().waitFor();
    const pluginsInstalledText = (await pluginsInstalled.textContent()) ?? "";
    const hasCustomizationsBtn = (await page.getByTestId("hub-plugins-open-customizations").count()) === 1;

    // 12b. Turn-scoped Review mode (For Turn header + single Agent Edits toggle + 300px prompt visibility & overlay rail).
    const turnReviewBtn = page.getByRole("button", { name: /^Review$/ }).first();
    await turnReviewBtn.waitFor();
    await turnReviewBtn.click();
    const turnHeader = page.getByTestId("turn-review-header");
    await turnHeader.waitFor();
    await page.evaluate(() => {
      document.documentElement.style.setProperty("--panel-w", "300px");
    });
    await page.waitForTimeout(100);
    const turnReviewMetrics = await page.evaluate(() => {
      const hdr = document.querySelector('[data-testid="turn-review-header"]');
      const sheet = document.querySelector("[data-right-panel-sheet]");
      const sidebarToggleButtons = [...(hdr?.querySelectorAll("button[data-panel-toggle]") ?? [])];
      const promptSpan = hdr?.querySelector("span.truncate");
      const toggleBtn = hdr?.querySelector('[data-testid="toggle-agent-edits-rail"]');
      return {
        sidebarToggleCount: sidebarToggleButtons.length,
        toggleStateBeforeOpen: toggleBtn?.getAttribute("data-state"),
        railHiddenBeforeOpen: !document.querySelector('[data-testid="agent-edits-rail"]'),
        promptWidthAt300: Math.round(promptSpan?.getBoundingClientRect().width ?? 0),
        sheetOverflowAt300: sheet ? sheet.scrollWidth > sheet.clientWidth + 1 : true,
      };
    });
    // Single click opens Agent Edits overlay rail at 300px with 0 horizontal sheet overflow; Escape dismisses it cleanly.
    await page.getByTestId("toggle-agent-edits-rail").click();
    await page.getByTestId("agent-edits-rail").waitFor();
    const railAt300 = await page.evaluate(() => {
      const sheet = document.querySelector("[data-right-panel-sheet]");
      const rail = document.querySelector('[data-testid="agent-edits-rail"]');
      const backdrop = document.querySelector('[data-testid="agent-edits-rail-backdrop"]');
      const toggleBtn = document.querySelector('[data-testid="toggle-agent-edits-rail"]');
      const sBox = sheet?.getBoundingClientRect();
      const rBox = rail?.getBoundingClientRect();
      return {
        toggleStateWhenOpen: toggleBtn?.getAttribute("data-state"),
        hasBackdrop: !!backdrop,
        sheetOverflowWithRail: sheet ? sheet.scrollWidth > sheet.clientWidth + 1 : true,
        railInsideSheet: !!sBox && !!rBox && rBox.left >= sBox.left - 1 && rBox.right <= sBox.right + 1 && rBox.width > 0,
      };
    });
    await page.keyboard.press("Escape");
    await page.getByTestId("agent-edits-rail").waitFor({ state: "detached" });
    const railDismissedByEscape =
      (await page.getByTestId("toggle-agent-edits-rail").getAttribute("data-state")) === "closed";
    await page.getByTestId("turn-review-clear").click();
    await page.evaluate(() => {
      document.documentElement.style.setProperty("--panel-w", "420px");
    });

    // 12c. Direct 1-click Hide bottom terminal dock button hides the dock cleanly.
    await page.getByTestId("terminal-dock-hide").click();
    const dockHiddenAfterClick = (await page.getByTestId("panel-terminal").count()) === 0;

    // 13. SwarmBoardView at 420px: activate live swarm via /swarm, then open Swarm tab via + hub (quiet swarm per #1828), verify roving keyboard tabs + zero horizontal overflow.
    const composer = page.locator("[data-composer-box]").first();
    const composerInput = composer.locator("textarea").first();
    if (await composerInput.isVisible()) {
      await composerInput.click();
      await composerInput.fill("/swarm Verify RightPanel parity");
      await page.keyboard.press("Escape");
      await composer.getByRole("button", { name: "Send", exact: true }).click();
    }
    if ((await page.getByTestId("swarm-board-view").count()) === 0) {
      await page.getByTestId("right-panel-new-tab").click();
      await page.getByTestId("hub-open-swarm").click();
    }
    await page.getByTestId("swarm-board-view").waitFor();
    const swarmOverviewTab = page.getByTestId("swarm-tab-overview");
    await swarmOverviewTab.focus();
    await page.keyboard.press("ArrowRight");
    const swarmNextSelected = await page.getByTestId("swarm-tab-board").getAttribute("aria-selected");
    const swarmOverflow = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="swarm-board-view"]');
      return el ? el.scrollWidth > el.clientWidth + 1 : true;
    });

    failed += report(`right-panel-parity (${mode})`, {
      "Vertical Overview Hub action list, live sections, 300px dock fit & Hide button":
        hubStripMetrics.listH > 0 &&
        !hubStripMetrics.listOverflow &&
        !hubStripMetrics.hubOverflow &&
        JSON.stringify(Object.keys(hubStripMetrics.sections)) === JSON.stringify(["subagents", "goals", "artifacts", "modified-files"]) &&
        Object.values(hubStripMetrics.sections).every(Boolean) &&
        hubStripMetrics.nativeControls === 0 &&
        hubStripMetrics.dockVisible &&
        hubStripMetrics.dockCollapsed &&
        hubStripMetrics.hasDockHide &&
        !narrowOverview300.hubOverflow &&
        narrowOverview300.dockFits &&
        dockHiddenAfterClick,
      "Turn-scoped Review has single Agent edits toggle, readable 300px prompt & 1-click dismissible overlay rail":
        turnReviewMetrics.sidebarToggleCount === 1 &&
        turnReviewMetrics.toggleStateBeforeOpen === "closed" &&
        turnReviewMetrics.railHiddenBeforeOpen &&
        turnReviewMetrics.promptWidthAt300 >= 24 &&
        !turnReviewMetrics.sheetOverflowAt300 &&
        railAt300.toggleStateWhenOpen === "open" &&
        railAt300.hasBackdrop &&
        !railAt300.sheetOverflowWithRail &&
        railAt300.railInsideSheet &&
        railDismissedByEscape,
      'Changes tab renamed cleanly (no duplicate "Review" tab pill)':
        hubChangesText.includes("Changes") && changesTabText.includes("Changes") && !changesTabText.includes("Review"),
      "0px hover shift on Changes file row + click-through invisible scrim":
        Math.abs(fileRowHovered.rowH - fileRowMetrics.rowH) <= 0.5 &&
        Math.abs(fileRowHovered.statsX - fileRowMetrics.statsX) <= 0.5 &&
        fileRowMetrics.overlayVis === "hidden" &&
        fileRowHovered.overlayVis === "visible" &&
        fileRowHovered.overlayPE === "none",
      "0px hover shift on inactive WorkspaceTabStrip tab":
        Math.abs(inactiveTabAfter.tabW - inactiveTabBefore.tabW) <= 0.5 &&
        Math.abs(inactiveTabAfter.titleW - inactiveTabBefore.titleW) <= 0.5 &&
        Math.abs(inactiveTabAfter.titleX - inactiveTabBefore.titleX) <= 0.5,
      "CombinedDiffView single sticky header + on-demand Jump strip":
        jumpHiddenAtRest && jumpVisibleOnDemand,
      "Narrow 300px RightPanel has zero overflow & pinned + button":
        !narrow300.panelOverflow && !narrow300.sheetOverflow && narrow300.plusInside,
      "Side question tab captures snapshot, answers, and offers Insert into chat":
        snapText.includes("Stabilize right panel hover geometry") && hasInsertBtn,
      "SplitPaneTree draws the two-way workbench as two panes, each with its header":
        splitPaneCount === 2,
      "No lone + in the panel header while zero tabs are open":
        zeroTabPlus.tabs > 0 || zeroTabPlus.plus === 0,
      "Artifacts tab shows Session | Team toggle when local + org coexist":
        hasSessionTeam,
      "Terminal opens first-class multi-tab right-panel terminals (#1829)":
        terminalTabCount >= 2 && terminalViewCount >= 2,
      "FileTreeView 26px density + 0px hover shift + click-through attach/copy scrim":
        treeRest.h === 26 &&
        treeHover.h === 26 &&
        Math.abs(treeHover.nameX - treeRest.nameX) <= 0.5 &&
        treeRest.overlayVis === "hidden" &&
        treeHover.overlayVis === "visible" &&
        treeHover.overlayPE === "none" &&
        treeRest.actionCount === 2,
      "BrowserPanel StartPage surfaces live localhost port chip + routes artifact:// URL":
        livePortDetected && browserTabCount >= 1,
      "RightPanelPluginsTab shows inline installed skills/plugins/MCP with status pills":
        pluginsInstalledText.includes("ui-design-audit") &&
        pluginsInstalledText.includes("Installed") &&
        pluginsInstalledText.includes("github") &&
        hasCustomizationsBtn,
      "SwarmBoardView at 420px supports roving arrow tabs with 0 overflow":
        swarmNextSelected === "true" && !swarmOverflow,
      "no page errors": errors.length === 0,
    }, {
      hubStripMetrics,
      narrowOverview300,
      turnReviewMetrics,
      railAt300,
      railDismissedByEscape,
      dockHiddenAfterClick,
      hubChangesText,
      changesTabText,
      fileRowMetrics,
      fileRowHovered,
      inactiveTabBefore,
      inactiveTabAfter,
      narrow300,
      splitPaneCount,
      terminalTabCount,
      terminalViewCount,
      treeRest,
      treeHover,
      livePortDetected,
      browserTabCount,
      pluginsInstalledText,
      hasCustomizationsBtn,
      swarmNextSelected,
      swarmOverflow,
      errors,
    });

    await page.close();
  }
} finally {
  await browser.close();
  server.close();
}

process.exit(failed ? 1 : 0);
