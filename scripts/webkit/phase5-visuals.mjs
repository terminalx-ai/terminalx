#!/usr/bin/env node
// Interactive Playwright WebKit E2E & visual verification for Phase 5:
//   - Track 1: Zero-Terminal SSH Auth (`auth-relay/1` banner & opt-in lending disclosure)
//   - Track 2: Zero-Stuck-Turn Reliability (Auto-Resume countdown chip & inline re-auth)
//   - Track 3: Local-to-Remote RPC Parity (remote Verify PR & Semantic Review)
//   - Track 4: 60-Second Guided First-Run Quick Setup (Steps 1, 2, 3 & Welcome checklist)
//
// Run after `vite build`:
//   PHASE5_SHOTS=docs/assets/phase5 node scripts/webkit/phase5-visuals.mjs
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { launch, open, openConversation, openSettingsSection, report, serve } from "./harness.mjs";

const shots = process.env.PHASE5_SHOTS || "docs/assets/phase5";
await mkdir(shots, { recursive: true });

const server = await serve();
const browser = await launch();
let failed = 0;

const HARNESSES = [
  { id: "claude", name: "Claude Code", binary: "claude", available: true, installable: true, installHint: "npm install -g @anthropic-ai/claude-code", installUrl: "https://docs.anthropic.com", caps: { images: true, steer: true, permissionModes: true, effort: true, slashCommands: true, atMentions: true, fork: true, resume: true } },
  { id: "codex", name: "Codex", binary: "codex", available: true, installable: true, installHint: "npm install -g @openai/codex", installUrl: "https://openai.com", caps: { images: true, steer: true, permissionModes: true, effort: true, slashCommands: true, atMentions: true, fork: true, resume: true } },
  { id: "antigravity", name: "Antigravity", binary: "agy", available: true, installable: false, installHint: "", installUrl: "https://antigravity.google/docs/getting-started?tab=cli", caps: { images: true, steer: true, permissionModes: true, effort: true, slashCommands: true, atMentions: true, fork: true, resume: true } },
  { id: "gemini", name: "Gemini CLI", binary: "gemini", available: false, installable: false, installHint: "npm install -g @google/gemini-cli", installUrl: "https://github.com/google-gemini/gemini-cli", caps: { images: true, steer: false, permissionModes: true, effort: false, slashCommands: true, atMentions: true, fork: false, resume: true } },
];

const SSH_HOSTS = [
  { alias: "gpu-train-a100", hostName: "10.24.8.14", user: "ubuntu", port: 22 },
  { alias: "prod-build-arm64", hostName: "10.24.9.31", user: "builder", port: 2222 },
  { alias: "staging-eu-01", hostName: "staging.internal.example", user: "deploy", port: 22 },
];

const FOUND_PROJECTS = [
  { path: "/repos/terminalx-app", name: "terminalx-app", agents: ["claude", "codex"] },
  { path: "/repos/inference-engine", name: "inference-engine", agents: ["claude"] },
  { path: "/repos/design-tokens", name: "design-tokens", agents: ["codex"] },
];

const MODELS = [
  { id: "claude-opus-4-6", label: "Claude Opus 4.6", harness: "claude", efforts: ["low", "medium", "high", "max"], defaultEffort: "high", acceptsImages: true, isDefault: true, upgrade: null, description: "Deep architecture & complex reasoning" },
  { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", harness: "claude", efforts: ["low", "medium", "high"], defaultEffort: "medium", acceptsImages: true, isDefault: false, upgrade: null, description: "Balanced daily coding" },
  { id: "gpt-5.4", label: "GPT-5.4", harness: "codex", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "high", acceptsImages: true, isDefault: true, upgrade: null, description: "Fast autonomous coding" },
];

const sharedExtra = `
  localStorage.setItem("raccoon.mode", "dark");
  window.__PW_STUB__.answers.list_harnesses = ${JSON.stringify(HARNESSES)};
  window.__PW_STUB__.answers.list_models = ${JSON.stringify(MODELS)};
  window.__PW_STUB__.answers.discover_ssh_config_hosts = ${JSON.stringify(SSH_HOSTS)};
  window.__PW_STUB__.answers.projects_found = ${JSON.stringify(FOUND_PROJECTS)};
  window.__PW_STUB__.answers.check_agent_readiness = ({ harness }) => {
    if (harness === "claude") return { state: "ready", checkedAt: "2026-12-22T08:00:00Z", version: "2.1.14", loginMethod: "Claude subscription" };
    if (harness === "codex") return { state: "signed_out", checkedAt: "2026-12-22T08:00:00Z", version: "0.153.4" };
    if (harness === "antigravity") return { state: "signed_out", checkedAt: "2026-12-22T08:00:00Z", version: "1.4.2" };
    return { state: "missing", checkedAt: "2026-12-22T08:00:00Z", version: null };
  };
  const sidekickState = {
    enabled: false,
    activeProfileId: null,
    rules: {
      delegateRepoSearch: true,
      delegateLogParsing: true,
      delegateTestLoops: true,
      delegateDiffSummaries: true,
      maxSummaryChars: 4000,
      maxSidekickTurns: 4,
      readOnlySidekick: true,
    },
    profiles: [
      { id: "frontier-fast", name: "Frontier + Fast Sidekick", leadHarness: "claude", leadModel: "claude-opus-4-6", sidekickHarness: "claude", sidekickModel: "claude-haiku-4-5" },
      { id: "codex-fast", name: "Codex + Fast Sidekick", leadHarness: "codex", leadModel: "gpt-5.4", sidekickHarness: "codex", sidekickModel: "gpt-5.4-mini" },
    ],
  };
  window.__PW_STUB__.answers.sidekick_get_settings = () => ({ ...sidekickState });
  window.__PW_STUB__.answers.sidekick_set_settings = ({ settings }) => {
    Object.assign(sidekickState, settings);
    return { ...sidekickState };
  };
  window.__PW_STUB__.answers.computer_permission_status = {
    platform: "macos",
    helperAppPath: "/Applications/TerminalX.app",
    helperUnavailableReason: null,
    permissions: [
      { id: "accessibility", status: "granted" },
      { id: "screenshots", status: "granted" },
    ],
  };
  window.__PW_STUB__.answers.antigravity_sign_in_start = () => ({
    flowId: "agy-flow-demo",
    accountKey: "local",
    phase: "waiting",
    authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=demo",
  });
  window.__PW_STUB__.answers.antigravity_sign_in_status = () => ({
    flowId: "agy-flow-demo",
    accountKey: "local",
    phase: "waiting",
    authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=demo",
  });
`;

try {
  // ── 1. Welcome Screen + 60-Second Guided Quick Setup (Steps 1, 2, 3)
  {
    const page = await open(browser, server.url, { cloud: false, localProjects: 0 }, { width: 1360, height: 900 }, {
      extra: sharedExtra,
    });
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));

    await page.waitForTimeout(700);
    // Open Setup guide sheet first to capture the updated OnboardingChecklist with SSH host summary & 60s Quick Setup entry point
    const setupGuideBtn = page.getByRole("button", { name: /Setup guide/i }).first();
    await setupGuideBtn.waitFor({ timeout: 5000 });
    await setupGuideBtn.click();
    await page.getByTestId("onboarding-open-quick-setup").waitFor({ timeout: 5000 });
    await page.waitForTimeout(400);
    await page.screenshot({ path: join(shots, "01-welcome-onboarding.png") });

    // Launch 60-Second Guided Quick Setup flow
    await page.getByTestId("onboarding-open-quick-setup").click();

    const dialog = page.getByTestId("quick-setup-dialog");
    await dialog.waitFor({ timeout: 5000 });
    await page.waitForTimeout(500);

    // Step 1: Detected Coding Agents
    await page.screenshot({ path: join(shots, "02-quick-setup-step1-agents.png") });

    // Step 2: Optional SSH Fleet Discovery
    await page.getByTestId("quick-setup-next").click();
    await page.getByTestId("quick-setup-ssh-host-gpu-train-a100").waitFor({ timeout: 5000 });
    await page.waitForTimeout(400);
    await page.screenshot({ path: join(shots, "03-quick-setup-step2-ssh-fleet.png") });

    // Step 3: Smart Starter Defaults (toggle Lead + Sidekick ON so user sees active state!)
    await page.getByTestId("quick-setup-next").click();
    const sidekickSwitch = page.getByTestId("quick-setup-sidekick-toggle");
    await sidekickSwitch.waitFor({ timeout: 5000 });
    await sidekickSwitch.click();
    await page.waitForTimeout(400);
    await page.screenshot({ path: join(shots, "04-quick-setup-step3-starter-defaults.png") });

    failed += report("Phase 5 — 60s Quick Setup Flow (Steps 1-3)", {
      "Quick Setup dialog rendered cleanly": await dialog.isVisible(),
      "no browser page errors": errors.length === 0,
    }, { errors });

    await page.close();
  }

  // ── 2. Zero-Stuck-Turn Auto-Resume Countdown + Mid-Turn Inline Recovery
  {
    const now = Date.now();
    const resetsAtMs = now + 14 * 60 * 1000;
    const at = new Date(now).toISOString();
    const demoEvents = [
      { id: "e1", seq: 1, sessionId: "local-s1", tabId: "lt-pty", harness: "claude", ts: at, payload: { type: "user_message", text: "Implement end-to-end encrypted OAuth callback state-swapping and verify all Rust tests.", queued: false } },
      { id: "e2", seq: 2, sessionId: "local-s1", tabId: "lt-pty", harness: "claude", ts: at, payload: { type: "turn_started" } },
      { id: "e3", seq: 3, sessionId: "local-s1", tabId: "lt-pty", harness: "claude", ts: at, payload: { type: "assistant_text", text: "I updated auth_relay.rs with one-shot state-swapped loopback callbacks and verified all E2EE round-trip tests. Next I will wire the isolated per-grant Codex tmpfs home..." } },
      { id: "e4", seq: 4, sessionId: "local-s1", tabId: "lt-pty", harness: "claude", ts: at, payload: { type: "turn_completed", status: "error", finalText: "Your 5-hour usage limit is reached. Resets in 14 minutes.", durationMs: 4200, authFailed: false } },
    ];
    const demoAutoResume = [{
      sessionId: "local-s1",
      tabId: "lt-pty",
      dispatchId: "ar-demo-1",
      status: "armed",
      resetsAtMs,
      resumeAtMs: resetsAtMs + 10000,
      armedAtMs: now,
      updatedAtMs: now,
      window: "five_hour",
      capped: false,
      attemptsUsed: 0,
      maxAttempts: 3,
      snoozeCount: 0,
      isSwarmWorker: false,
    }];
    const page = await open(browser, server.url, { cloud: false, localProjects: 1, localSession: true }, { width: 1360, height: 900 }, {
      extra: `
        ${sharedExtra}
        window.__PW_STUB__.answers.load_tab_events = () => ${JSON.stringify(demoEvents)};
        window.__PW_STUB__.answers.session_auto_resume_list = ${JSON.stringify(demoAutoResume)};
        window.__PW_STUB__.answers.session_auto_resume_get = () => (${JSON.stringify(demoAutoResume)}[0]);
        window.__PW_STUB__.answers.agent_accounts_list = () => ({
          agent: "claude",
          accounts: [
            { id: "local", agent: "claude", kind: "subscription", label: "Personal Pro", email: "dev@example.com", plan: "Pro", local: true, isDefault: true },
            { id: "work-1", agent: "claude", kind: "subscription", label: "Team Max", email: "team@example.com", plan: "Max", local: false, isDefault: false },
          ],
        });
      `,
    });
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));

    await openConversation(page, "Local long session");
    await page.waitForTimeout(900);

    await page.screenshot({ path: join(shots, "05-zero-stuck-turn-auto-resume.png") });

    const bodyText = await page.locator("body").textContent();
    failed += report("Phase 5 — Zero-Stuck-Turn Auto-Resume Countdown", {
      "Usage-limit failure card & auto-resume controls visible": /Snooze|Auto-resum|usage limit/i.test(bodyText ?? ""),
      "no browser page errors": errors.length === 0,
    }, { errors });

    await page.close();
  }

  // ── 3. Settings -> Agents (Antigravity + Accounts + Quick Setup Reopen)
  {
    const page = await open(browser, server.url, { cloud: false, localProjects: 1 }, { width: 1360, height: 900 }, {
      extra: `
        ${sharedExtra}
        window.__PW_STUB__.answers.agent_accounts_list = ({ agent }) => ({
          agent,
          accounts: [
            { id: "local", agent, kind: "subscription", label: "This Mac", email: "dev@example.com", plan: "Max", local: true, isDefault: true },
          ],
        });
        window.__PW_STUB__.answers.antigravity_auth_config = () => ({
          accountKey: "local",
          authMethod: "oauth-personal",
          hasApiKey: false,
        });
      `,
    });
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));

    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const settings = page.getByRole("dialog", { name: "Settings", exact: true });
    await settings.waitFor({ timeout: 5000 });
    const nav = settings.getByRole("navigation", { name: "Settings sections" });
    await nav.waitFor({ timeout: 5000 });
    await nav.getByRole("button", { name: "Models", exact: true }).click();
    await page.waitForTimeout(700);
    await page.screenshot({ path: join(shots, "06-settings-agents-overview.png") });

    failed += report("Phase 5 — Settings → Agents", {
      "Settings Agents section renders cleanly": await settings.isVisible(),
      "no browser page errors": errors.length === 0,
    }, { errors });

    await page.close();
  }
} finally {
  await browser.close();
  server.close();
}

process.exit(failed > 0 ? 1 : 0);
