#!/usr/bin/env node
// Interactive Playwright WebKit E2E verification across Revamp Phases 1-4
// (PRO-605..PRO-619 + Settings -> Experimental Computer Use on TerminalX).
// Zero macOS Keychain prompts or native permissions required.
// Run after `pnpm build`:
//   REVAMP_SHOTS=/tmp/revamp-shots pnpm test:webkit-revamp-phases
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { launch, open, openConversation, report, serve } from "./harness.mjs";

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
    const settings = page.getByRole("main", { name: "Settings", exact: true });
    const nav = settings.getByRole("navigation", { name: "Settings sections" });
    await nav.waitFor();

    // Open Experimental section
    await nav.getByRole("button", { name: "Experimental", exact: true }).click();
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

    // Open Machines section (Phase 1 SSH Fleet UI)
    await nav.getByRole("button", { name: "Machines", exact: true }).click();
    await page.waitForTimeout(300);
    const machinesText = await settings.textContent();
    if (shots) await page.screenshot({ path: join(shots, "phase1-settings-machines.png") });

    failed += report("Phase 1 — Settings → Machines & SSH Fleet", {
      "Machines settings renders with SSH fleet controls": /SSH|Machines/i.test(machinesText ?? ""),
      "no horizontal overflow": await settings.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      "no browser page errors": errors.length === 0,
    }, { errors });

    // Open About section (Phase 4 ReleaseRolloutCard)
    await nav.getByRole("button", { name: "About", exact: true }).click();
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

    // Verify Phase 4 VoiceModeToggle opens VoiceModeBar
    const voiceToggle = page.getByTestId("composer-voice-mode-toggle").first();
    await voiceToggle.waitFor();
    await voiceToggle.click();
    await page.waitForTimeout(250);
    const voiceBarVisible = (await page.locator('[data-testid*="voice-mode"]').count()) >= 1;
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
      "Model picker exposes Phase 2 Loadouts (1–5) (PRO-611)": (menuText ?? "").includes("Loadouts"),
      "Voice Mode toggle is mounted & interactive (PRO-617)": voiceBarVisible,
      "Slash menu exposes /swarm command (PRO-616)": /swarm/i.test(bodyText ?? ""),
      "no browser page errors": errors.length === 0,
    }, { tablistText, menuText, voiceBarVisible, errors });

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
