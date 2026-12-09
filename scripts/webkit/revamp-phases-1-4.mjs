#!/usr/bin/env node
// Interactive Playwright WebKit E2E verification across Revamp Phases 1-4
// (PRO-605..PRO-619 + Settings -> Experimental Computer Use on TerminalX).
// Zero macOS Keychain prompts or native permissions required.
// Run after `pnpm build`:
//   REVAMP_SHOTS=/tmp/revamp-shots pnpm test:webkit-revamp-phases
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { launch, open, openConversation, openRightPanelTab, report, serve } from "./harness.mjs";

const shots = process.env.REVAMP_SHOTS;
if (shots) await mkdir(shots, { recursive: true });

const server = await serve();
const browser = await launch();
let failed = 0;

try {
  // ── 1. Phase 1 & Phase 4 Settings: Experimental toggles, Machines SSH Fleet, About Release Rollout
  {
    const page = await open(browser, server.url, { cloud: false, localProjects: 2 }, { width: 1360, height: 900 }, {
      extra: `
        localStorage.setItem("raccoon.mode", "dark");
        const exp = {
          nativeCodex: false,
          sessionCost: false,
          orchestratorRuns: true,
          localVmTasks: false,
          opencode: false,
          cursor: false,
          customAgents: false,
          jira: false,
          gitlab: false,
          bots: false,
          matrixWorkingIndicator: false,
          agentToolsMcp: true,
          agentSessionToolsMcp: false,
          graphiteStacks: false,
          experimentalChatTerminalHandoff: false,
          experimentalLegacyPtyAgent: false,
          computerUseOwnApp: true,
        };
        window.__PW_STUB__.answers.experimental_settings = () => ({ ...exp });
        window.__PW_STUB__.answers.set_experimental_settings = (args = {}) => {
          const patch = args.patch ?? args;
          Object.assign(exp, patch);
          setTimeout(() => window.__PW_STUB__.emit("experimental_settings_changed", { ...exp }), 0);
          return { ...exp };
        };
        window.__PW_STUB__.answers.ssh_discover_configs = [];
        window.__PW_STUB__.answers.ssh_fleet_status = { hosts: [], policies: [] };
      `,
    });
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));

    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const settings = page.getByRole("dialog", { name: "Settings", exact: true });
    const nav = settings.getByRole("navigation", { name: "Settings sections" });
    await nav.waitFor();

    // Open General -> Experimental subtab (PR #1767 grouped settings)
    await nav.getByRole("button", { name: "General", exact: true }).click();
    await settings.getByRole("tab", { name: "Experimental", exact: true }).click();
    const expRoot = page.getByTestId("experimental-settings");
    await expRoot.waitFor();

    const handoff = expRoot.getByRole("switch", { name: "Chat↔Terminal handoff" });
    const legacyPty = expRoot.getByRole("switch", { name: "Legacy PTY agent mode" });
    const ownApp = expRoot.getByRole("switch", { name: "Computer Use on TerminalX" });
    await ownApp.waitFor();

    const handoffDefault = await handoff.getAttribute("aria-checked");
    const legacyPtyDefault = await legacyPty.getAttribute("aria-checked");
    const ownAppDefault = await ownApp.getAttribute("aria-checked");

    // Toggle Computer Use on TerminalX OFF then back ON
    await ownApp.click();
    await page.waitForFunction(() => document.querySelector('[aria-label="Computer Use on TerminalX"]')?.getAttribute("aria-checked") === "false");
    const ownAppAfterOff = await ownApp.getAttribute("aria-checked");
    await ownApp.click();
    await page.waitForFunction(() => document.querySelector('[aria-label="Computer Use on TerminalX"]')?.getAttribute("aria-checked") === "true");
    const ownAppAfterOn = await ownApp.getAttribute("aria-checked");

    if (shots) await page.screenshot({ path: join(shots, "phase1-settings-experimental.png") });

    failed += report("Phase 1 — Settings → Experimental switches", {
      "Chat↔Terminal handoff defaults OFF (PRO-606)": handoffDefault === "false",
      "Legacy PTY agent mode defaults OFF (PRO-606)": legacyPtyDefault === "false",
      "Computer Use on TerminalX defaults ON": ownAppDefault === "true",
      "Computer Use on TerminalX toggles OFF and back ON cleanly": ownAppAfterOff === "false" && ownAppAfterOn === "true",
      "no browser page errors": errors.length === 0,
    }, { handoffDefault, legacyPtyDefault, ownAppDefault, ownAppAfterOff, ownAppAfterOn, errors });

    // Open Application -> Machines & SSH subtab (Phase 1 SSH Fleet UI)
    await nav.getByRole("button", { name: "Application", exact: true }).click();
    await settings.getByRole("tab", { name: "Machines & SSH", exact: true }).click();
    await page.waitForTimeout(300);
    const machinesText = await settings.textContent();
    if (shots) await page.screenshot({ path: join(shots, "phase1-settings-machines.png") });

    failed += report("Phase 1 — Settings → Machines & SSH Fleet", {
      "Machines settings renders with SSH fleet controls": /SSH|Machines/i.test(machinesText ?? ""),
      "no horizontal overflow": await settings.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      "no browser page errors": errors.length === 0,
    }, { errors });

    // Open Application -> Updates & About subtab (Phase 4 ReleaseRolloutCard inside Advanced Settings)
    await settings.getByRole("tab", { name: "Updates & About", exact: true }).click();
    const advancedDetails = settings.locator('details[data-testid="about-advanced-settings"]');
    await advancedDetails.waitFor();
    if (!(await advancedDetails.evaluate((el) => el.open))) {
      await advancedDetails.locator("> summary").click();
    }
    const rolloutCard = settings.getByTestId("release-rollout-card");
    await rolloutCard.waitFor();
    const currentVersionText = await settings.getByTestId("release-current-version").textContent();
    const watchdogText = await settings.getByTestId("watchdog-status-row").textContent();
    const aboutText = await settings.textContent();
    if (shots) await page.screenshot({ path: join(shots, "phase4-settings-about-rollout.png") });

    failed += report("Phase 4 — Settings → About & Release Rollout Card", {
      "ReleaseRolloutCard mounts cleanly without trim crash (PRO-618)": (await rolloutCard.isVisible()),
      "Displays normalized app version & channel chip": /v0\.2\.47\s*·\s*Stable/.test(currentVersionText ?? ""),
      "Displays healthy UI hang watchdog telemetry": /Healthy/i.test(watchdogText ?? ""),
      "About section renders release channel & updates controls": /Stable|Beta|Canary|Release|Updates/i.test(aboutText ?? ""),
      "no browser page errors": errors.length === 0,
    }, { currentVersionText, watchdogText, errors });

    await page.close();
  }

  // ── 2. Phases 1, 2, 3 & 4 Live Session: Tab Strip, Model Loadouts (1-5), VoiceModeToggle/Bar, /swarm
  {
    const claudeModel = (id, label, isDefault = false) => ({
      id,
      label,
      harness: "claude",
      efforts: ["low", "medium", "high", "xhigh", "max"],
      defaultEffort: "high",
      acceptsImages: true,
      isDefault,
      upgrade: null,
      description: null,
    });
    const models = [
      claudeModel("claude-opus-5-5", "Opus 5.5", true),
      claudeModel("claude-sonnet-5-5", "Sonnet 5.5", false),
    ];
    const page = await open(browser, server.url, { cloud: false, localProjects: 1, localSession: true }, { width: 1400, height: 900 }, {
      extra: `
        localStorage.setItem("raccoon.mode", "dark");
        window.__PW_STUB__.answers.experimental_settings = {
          nativeCodex: false,
          orchestratorRuns: true,
          agentToolsMcp: true,
          experimentalChatTerminalHandoff: false,
          experimentalLegacyPtyAgent: false,
          computerUseOwnApp: true,
        };
        window.__PW_STUB__.answers.list_models = ${JSON.stringify(models)};
        window.__PW_STUB__.answers.swarm_list = [];
      `,
    });
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));

    await openConversation(page, "Local long session");
    const tablist = page.getByRole("tablist", { name: "Workspace tabs" });
    await tablist.waitFor();
    const tablistText = await tablist.textContent();

    const composer = page.locator("[data-composer-box]").first();
    await composer.waitFor();

    // Verify Phase 2 Loadouts inside Model Picker
    const modelPicker = page.getByTestId("model-picker").first();
    await modelPicker.click();
    const menu = page.getByRole("menu").first();
    await menu.waitFor();
    const menuText = await menu.textContent();
    if (shots) await page.screenshot({ path: join(shots, "phase2-composer-loadouts.png") });
    await page.keyboard.press("Escape");

    // Verify Phase 4 Voice mode inside the Composer + menu opens VoiceModeBar
    const plusMenu = composer.getByTestId("composer-options-menu").first();
    await plusMenu.waitFor();
    await plusMenu.click();
    const voiceOption = page.getByTestId("composer-option-voice-mode");
    await voiceOption.waitFor();
    await voiceOption.click();
    const voiceBar = page.getByTestId("voice-mode-bar");
    await voiceBar.waitFor();
    const voiceBarVisible = await voiceBar.isVisible();
    if (shots) await page.screenshot({ path: join(shots, "phase4-composer-voice-mode.png") });

    // Verify Phase 3 /swarm slash command menu appears
    const input = composer.locator("textarea, [contenteditable='true']").first();
    await input.click();
    await input.fill("/swarm");
    await page.waitForTimeout(250);
    const bodyText = await page.locator("body").textContent();
    if (shots) await page.screenshot({ path: join(shots, "phase3-composer-swarm-slash.png") });

    failed += report("Phases 1–4 — Live Session (Tab Strip, Loadouts, Voice Mode, /swarm)", {
      "Workspace tab strip renders agent tabs cleanly (PRO-606)": /claude tab/i.test(tablistText ?? ""),
      "Model picker exposes Phase 2 Quick Slots (1–5) (PRO-611)": (menuText ?? "").includes("Quick Slots"),
      "Voice Mode toggle is mounted & interactive (PRO-617)": voiceBarVisible,
      "Slash menu exposes /swarm command (PRO-616)": /swarm/i.test(bodyText ?? ""),
      "no browser page errors": errors.length === 0,
    }, { tablistText, menuText, voiceBarVisible, errors });

    await page.close();
  }

  // ── 3. PRO-620..PRO-624 AntiMatter V2 Swarm Parity: RightPanel Swarm Tab, Overview, Board, Hive Graph
  {
    const mockSwarm = {
      swarmId: "swarm-demo-1",
      title: "Build Swarm API Parity",
      goal: "Implement AntiMatter V2 swarm parity end to end",
      rootDir: "/repos/p0",
      createdAt: "2026-12-04T12:00:00Z",
      updatedAt: "2026-12-04T12:05:00Z",
      workers: [
        {
          id: "member-coord",
          name: "coordinator",
          role: "Swarm Coordinator",
          model: "claude-opus-5-5",
          desiredModel: "claude-opus-5-5",
          appliedModel: "claude-opus-5-5",
          state: "working",
          wakeMode: "working",
          ownedSlice: "Coordinate API & UI",
          workspaceMode: "inherit",
          machineTarget: { kind: "local", hostId: "local" },
          lastReadSeq: 2,
          lastNudgedSeq: 2,
          lastPostSeq: 1,
          sessionId: "local-s1",
          tabId: "lt-pty",
        },
        {
          id: "member-backend",
          name: "backend",
          role: "Worker",
          model: "claude-opus-5-5",
          desiredModel: "claude-opus-5-5",
          appliedModel: "claude-opus-5-5",
          state: "waiting",
          wakeMode: "mentions",
          ownedSlice: "src-tauri/src/swarm_board.rs",
          workspaceMode: "share",
          machineTarget: { kind: "local", hostId: "local" },
          lastReadSeq: 2,
          lastNudgedSeq: 1,
          lastPostSeq: 2,
          sessionId: "local-s1",
          tabId: "lt-chat",
        },
      ],
      messages: [
        {
          seq: 1,
          sender: "coordinator",
          text: "@backend implement the wake queue and report back.",
          createdAt: "2026-12-04T12:01:00Z",
          mentions: ["backend"],
          channelMentions: [],
          threadId: "t-core",
        },
        {
          seq: 2,
          sender: "backend",
          text: "@coordinator Wake queue and checkpoint tests are green.",
          createdAt: "2026-12-04T12:04:00Z",
          mentions: ["coordinator"],
          channelMentions: [],
          threadId: "t-core",
        },
      ],
      tasks: [],
      threads: [{ id: "t-core", title: "Core Engine", goal: "Wake queue parity", status: "active", createdAt: "2026-12-04T12:00:00Z" }],
      lastReadSeq: 2,
      overview: {
        revision: 2,
        source: "coordinator",
        updatedAt: "2026-12-04T12:04:30Z",
        overview: {
          version: 1,
          goal: { title: "AntiMatter Swarm Parity", line: "4 MCP tools, wake pump, and live board." },
          tasks: [
            { id: "task-1", title: "Wake queue & cursors", owners: ["backend"], state: "done", progress: { done: 3, total: 3 }, note: "13/13 tests pass" },
            { id: "task-2", title: "Live board UI", owners: ["coordinator"], state: "active", progress: { done: 1, total: 2 } },
            { id: "task-3", title: "Schema sign-off", owners: ["backend"], state: "blocked", note: "Waiting on host ID schema" },
          ],
          threads: [{ id: "th-1", title: "Swarm Host", goal: "Zero-polling wake loop", tasks: ["task-1", "task-2"] }],
        },
      },
      hostStats: {
        adapter: "claude-stdio",
        model: "claude-opus-5-5",
        modelProvider: "claude",
        busy: true,
        toolEvents: 5,
        toolFailures: 0,
        errors: [],
      },
    };
    const page = await open(browser, server.url, { cloud: false, localProjects: 1, localSessions: 1 }, { width: 1440, height: 900 }, {
      extra: `
        localStorage.setItem("raccoon.mode", "dark");
        const snap = ${JSON.stringify(mockSwarm)};
        window.__PW_STUB__.answers.experimental_settings = {
          nativeCodex: false,
          orchestratorRuns: true,
          agentToolsMcp: true,
          experimentalChatTerminalHandoff: false,
          experimentalLegacyPtyAgent: false,
          computerUseOwnApp: true,
        };
        window.__PW_STUB__.answers.swarm_create = (args = {}) => {
          if (args.sessionId) {
            for (const worker of snap.workers) worker.sessionId = args.sessionId;
          }
          return snap;
        };
        window.__PW_STUB__.answers.swarm_get = () => snap;
        window.__PW_STUB__.answers.swarm_get_snapshot = () => snap;
        window.__PW_STUB__.answers.swarm_list = () => [{ swarmId: snap.swarmId, title: snap.title, goal: snap.goal, workerCount: 2, activeWorkerCount: 2, updatedAt: snap.updatedAt }];
        window.__PW_STUB__.answers.swarm_get_overview = () => snap.overview;
        window.__PW_STUB__.answers.swarm_host_stats = () => snap.hostStats;
        window.__PW_STUB__.answers.send_message = () => ({ events: [] });
      `,
    });
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));

    await openConversation(page, "Chat 0");
    const composer = page.locator("[data-composer-box]").first();
    await composer.waitFor();

    // Submit /swarm to activate coordinator mode without auto-opening the RightPanel Swarm tab
    const input = composer.locator("textarea").first();
    await input.click();
    await input.fill("/swarm Implement AntiMatter V2 swarm parity");
    await page.keyboard.press("Escape");
    await composer.getByRole("button", { name: "Send", exact: true }).click();
    await page.waitForTimeout(400);

    const swarmAutoOpened = await page.getByTestId("panel-swarm").isVisible().catch(() => false);

    // Explicitly open the RightPanel and Swarm tab from the + Hub
    if (!(await page.locator("aside[data-right-panel]").isVisible().catch(() => false))) {
      await page.locator('button[aria-label="Toggle panel"]').first().click();
      await page.locator("aside[data-right-panel]").waitFor();
    }
    const swarmTabBtn = await openRightPanelTab(page, "swarm");
    const swarmTabActive =
      (await swarmTabBtn.getAttribute("aria-selected")) === "true"
      || (await swarmTabBtn.getAttribute("aria-pressed")) === "true";

    const boardRoot = page.getByTestId("swarm-board-view");
    await boardRoot.waitFor();
    const overviewText = await boardRoot.textContent();
    // A blocked task is its own Blocked group, never counted or listed under Running.
    const runningCard = boardRoot.getByTestId("swarm-overview-running");
    const blockedCard = boardRoot.getByTestId("swarm-overview-blocked");
    const runningText = (await runningCard.count()) ? await runningCard.textContent() : "";
    const blockedText = (await blockedCard.count()) ? await blockedCard.textContent() : "";
    const blockedCount = (await blockedCard.count()) ? await boardRoot.getByTestId("swarm-overview-blocked-count").textContent() : "";
    if (shots) await page.screenshot({ path: join(shots, "pro624-swarm-panel-overview.png") });

    // Clicking a worker opens its right-panel @worker tab without adding a top workspace tab
    const workspaceTabsBefore = await page.locator('[role="tablist"][aria-label="Workspace tabs"] [role="tab"]').count();
    await boardRoot.getByTestId("swarm-worker-card-backend").click();
    await page.getByTestId("panel-hub-subagent-backend").waitFor();
    const workspaceTabsAfter = await page.locator('[role="tablist"][aria-label="Workspace tabs"] [role="tab"]').count();
    await page.getByTestId("panel-core-tab-swarm").click();
    await boardRoot.waitFor();

    // Switch to Board tab
    await boardRoot.getByTestId("swarm-tab-board").click();
    await page.waitForTimeout(200);
    const boardTabText = await boardRoot.textContent();
    if (shots) await page.screenshot({ path: join(shots, "pro624-swarm-panel-board.png") });

    // Switch to Graph tab (5-tab single-column SwarmBoardView)
    await boardRoot.getByTestId("swarm-tab-graph").click();
    await boardRoot.getByTestId("swarm-graph-panel").waitFor();
    const hiveSvgCount = await boardRoot.getByTestId("swarm-graph-panel").locator("svg").count();
    if (shots) await page.screenshot({ path: join(shots, "pro624-swarm-panel-hive.png") });

    failed += report("PRO-620..PRO-624 — AntiMatter V2 Swarm Board Side Panel", {
      "Submitting /swarm does not auto-open RightPanel Swarm tab": !swarmAutoOpened,
      "Opening Swarm from the + Hub activates the first-class RightPanel Swarm tab": swarmTabActive,
      "Clicking a worker inspects it in the right panel without opening a workspace tab": workspaceTabsAfter === workspaceTabsBefore,
      "Overview renders published Goal, Tasks, Owners & Revision": /AntiMatter Swarm Parity/.test(overviewText ?? "") && /Wake queue & cursors/.test(overviewText ?? ""),
      "Board renders live @mention messages between coordinator & worker": /@backend implement the wake queue/.test(boardTabText ?? "") && /@coordinator Wake queue/.test(boardTabText ?? ""),
      "Hive tab renders SVG mention graph": hiveSvgCount >= 1,
      "Blocked tasks sit in their own Blocked group with a correct count, not under Running":
        /Schema sign-off/.test(blockedText ?? "") && !/Schema sign-off/.test(runningText ?? "") && blockedCount === "1",
      "no browser page errors": errors.length === 0,
    }, { swarmAutoOpened, swarmTabActive, workspaceTabsBefore, workspaceTabsAfter, hiveSvgCount, errors });

    await page.close();
  }
} finally {
  await browser.close();
  server.close();
}

if (failed > 0) {
  console.error(`revamp phases 1-4 check: ${failed} check(s) failed`);
  process.exit(1);
}
console.log("revamp phases 1-4 check: all checks passed");
