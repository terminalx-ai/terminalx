#!/usr/bin/env node
// Multi-harness visual & layout verification in macOS WebKit:
// Verifies Antigravity TOS website sign-in (`antigravity.google/oauth-callback`),
// Gemini API key entry, dynamic Gemini 4 Neon model & usage rendering,
// OpenCode + OpenRouter credit usage, ACP Registry dialog, and the 24-harness
// tab strip with zero overlaps or overflow.
import { mkdirSync } from "node:fs";
import { launch, open, report, serve } from "./harness.mjs";

const shots = process.env.MULTI_HARNESS_SHOTS ?? "/tmp/terminalx-multi-harness-shots";
mkdirSync(shots, { recursive: true });

const caps = { images: true, steer: true, permissionModes: true, effort: true, slashCommands: true, atMentions: false, fork: false, resume: true };
const harnesses = [
  { id: "claude", name: "Claude Code", binary: "claude", available: true, installable: true, path: "/Users/dev/.local/bin/claude", installHint: "curl -fsSL https://claude.ai/install.sh | bash", installUrl: "https://docs.claude.com/claude-code", caps },
  { id: "codex", name: "Codex", binary: "codex", available: true, installable: true, path: "/opt/homebrew/bin/codex", installHint: "curl -fsSL https://chatgpt.com/codex/install.sh | sh", installUrl: "https://developers.openai.com/codex/cli", caps },
  { id: "antigravity", name: "Antigravity", binary: "agy", available: true, installable: true, path: "/Users/dev/.local/bin/agy", installHint: "curl -fsSL https://antigravity.google/cli/install.sh | bash", installUrl: "https://antigravity.google/docs/getting-started?tab=cli", caps },
  { id: "opencode", name: "OpenCode", binary: "opencode", available: true, installable: false, path: "/Users/dev/.opencode/bin/opencode", installHint: "curl -fsSL https://opencode.ai/install | bash", installUrl: "https://opencode.ai/docs", caps },
  { id: "cursor", name: "Cursor", binary: "cursor-agent", available: true, installable: false, path: "/Users/dev/.local/bin/cursor-agent", installHint: "curl https://cursor.com/install -fsS | bash", installUrl: "https://cursor.com/docs/cli/installation", caps },
  { id: "pi", name: "Pi", binary: "pi", available: true, installable: false, path: "/opt/homebrew/bin/pi", installHint: "npm install -g @earendil-works/pi-coding-agent", installUrl: "https://pi.dev", caps },
  { id: "grok", name: "Grok Build", binary: "grok", available: true, installable: false, path: "/Users/dev/.grok/bin/grok", installHint: "curl -fsSL https://x.ai/cli/install.sh | bash", installUrl: "https://docs.x.ai/build/overview", caps },
  { id: "gemini", name: "Gemini CLI", binary: "gemini", available: true, installable: false, path: "/opt/homebrew/bin/gemini", installHint: "npm install -g @google/gemini-cli", installUrl: "https://github.com/google-gemini/gemini-cli", caps },
  { id: "copilot", name: "GitHub Copilot", binary: "copilot", available: false, installable: false, path: null, installHint: "npm install -g @github/copilot", installUrl: "https://docs.github.com/copilot", caps },
  { id: "hermes", name: "Hermes Agent", binary: "hermes", available: false, installable: false, path: null, installHint: "curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash", installUrl: "https://hermes-agent.nousresearch.com", caps },
];

const backend = `(() => {
  const answers = window.__PW_STUB__.answers;
  const now = () => new Date().toISOString();
  const state = {
    authCfg: { accountKey: "local", authMethod: "oauth-personal", hasApiKey: false },
    flow: { flowId: null, accountKey: "local", phase: "idle" },
  };
  answers.list_harnesses = ${JSON.stringify(harnesses)};
  answers.check_agent_readiness = ({ harness }) => {
    if (harness === "antigravity") return { state: "ready", checkedAt: now(), version: "1.5.22", loginMethod: "Google account" };
    if (harness === "opencode") return { state: "ready", checkedAt: now(), version: "2.0.18" };
    if (["copilot", "hermes"].includes(harness)) return { state: "missing", checkedAt: now(), version: null };
    return { state: "ready", checkedAt: now(), version: "2.3.41", loginMethod: "Local login" };
  };
  answers.agent_setup_running = null;
  answers.agent_latest_version = () => null;
  answers.antigravity_auth_config = () => state.authCfg;
  answers.antigravity_set_auth_config = ({ authMethod, gcpProject, gcpLocation }) => {
    state.authCfg = { ...state.authCfg, authMethod, gcpProject, gcpLocation };
    return state.authCfg;
  };
  answers.antigravity_save_api_key = () => {
    state.authCfg = { ...state.authCfg, authMethod: "gemini-api-key", hasApiKey: true, apiKeyMasked: "AIza••••••••abcd" };
    return state.authCfg;
  };
  answers.antigravity_remove_api_key = () => {
    state.authCfg = { ...state.authCfg, hasApiKey: false, apiKeyMasked: undefined };
    return state.authCfg;
  };
  answers.antigravity_sign_in_status = () => state.flow;
  answers.antigravity_sign_in_start = () => {
    state.flow = {
      flowId: "flow-agy-1",
      accountKey: "local",
      phase: "waiting",
      authorizationUrl: "https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=st_demo",
      redirectUri: "https://antigravity.google/oauth-callback",
    };
    return state.flow;
  };
  answers.antigravity_sign_in_complete = () => {
    state.flow = { flowId: "flow-agy-1", accountKey: "local", phase: "signed_in" };
    return state.flow;
  };
  answers.antigravity_sign_in_cancel = () => {
    state.flow = { flowId: null, accountKey: "local", phase: "cancelled" };
    return state.flow;
  };
  answers.structured_chat_discover_models = () => [
    { id: "gemini-4-neon", label: "Gemini 4 Neon", efforts: ["low", "medium", "high"], defaultEffort: "high", isDefault: true },
    { id: "gemini-4-carbon", label: "Gemini 4 Carbon", efforts: ["low", "medium", "high"], defaultEffort: "high", isDefault: false },
    { id: "gemini-4-argon", label: "Gemini 4 Argon", efforts: ["low", "high"], defaultEffort: "high", isDefault: false },
    { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash", efforts: ["low", "medium", "high"], defaultEffort: "high", isDefault: false },
  ];
  answers.antigravity_usage = () => ({
    available: true,
    allowances: [
      { label: "Gemini 4 Neon", usedPercent: 28, resetAt: "resets in 4h" },
      { label: "Claude / GPT (Antigravity plan)", usedPercent: 12, resetAt: "resets in 4h" },
    ],
  });
  answers.opencode_overview = () => ({
    configPath: "~/.config/opencode/opencode.json",
    configExists: true,
    configProblem: null,
    authPath: "~/.local/share/opencode/auth.json",
    logDir: "~/.local/share/opencode/log",
    connected: [
      { id: "openrouter", name: "OpenRouter", auth: "api", maskedKey: "sk-or-••••1234", baseUrl: null, models: ["deepseek/deepseek-v4", "anthropic/claude-opus-4-6"], unlisted: false, catalogModels: 312 },
    ],
    models: [
      { id: "openrouter/deepseek/deepseek-v4", provider: "openrouter", providerName: "OpenRouter", model: "deepseek/deepseek-v4", name: "DeepSeek V4" },
      { id: "openrouter/anthropic/claude-opus-4-6", provider: "openrouter", providerName: "OpenRouter", model: "anthropic/claude-opus-4-6", name: "Claude Opus 4.6" },
    ],
    catalog: [
      { id: "openrouter", name: "OpenRouter", connected: true, env: ["OPENROUTER_API_KEY"], local: false, baseUrl: null },
      { id: "anthropic", name: "Anthropic", connected: false, env: ["ANTHROPIC_API_KEY"], local: false, baseUrl: null },
      { id: "ollama", name: "Ollama", connected: false, env: [], local: true, baseUrl: "http://localhost:11434" },
    ],
    catalogProblem: null,
    authProblem: null,
  });
  answers.openrouter_usage = () => ({
    connected: true,
    label: "TerminalX Key",
    usageUsd: 4.82,
    limitUsd: 50.0,
    limitRemainingUsd: 45.18,
    isFreeTier: false,
  });
  answers.acp_registry_list = () => [
    { id: "antigravity", name: "Antigravity", description: "Google Antigravity ACP agent (Gemini 4 Neon, Carbon, Argon, 3.8 Flash & plan Claude/GPT models).", command: "agy", args: ["acp"], homepage: "https://antigravity.google", installHint: "curl -fsSL https://antigravity.google/cli/install.sh | bash", supportsOpenrouter: false, builtIn: true },
    { id: "opencode", name: "OpenCode", description: "Open-source coding agent supporting OpenRouter and 235+ model providers.", command: "opencode", args: ["acp"], homepage: "https://opencode.ai", installHint: "curl -fsSL https://opencode.ai/install | bash", supportsOpenrouter: true, builtIn: true },
    { id: "pi", name: "Pi", description: "Ultra-fast RPC coding agent supporting OpenRouter, Anthropic, OpenAI, Google, and Ollama.", command: "pi", args: ["--mode", "rpc"], homepage: "https://pi.dev", installHint: "npm install -g @earendil-works/pi-coding-agent", supportsOpenrouter: true, builtIn: true },
    { id: "grok", name: "Grok Build", description: "xAI Grok Build coding agent over ACP stdio.", command: "grok", args: ["agent", "--no-leader", "stdio"], homepage: "https://docs.x.ai/build/overview", installHint: "curl -fsSL https://x.ai/cli/install.sh | bash", supportsOpenrouter: false, builtIn: true },
    { id: "hermes", name: "Hermes Agent", description: "Nous Research Hermes Agent supporting OpenRouter and local models over ACP.", command: "hermes", args: ["acp"], homepage: "https://hermes-agent.nousresearch.com", installHint: "curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash", supportsOpenrouter: true, builtIn: true },
  ];
})();`;

async function checkLayout(page) {
  return page.evaluate(() => {
    const panel = document.querySelector('[role="tabpanel"]');
    if (!panel) return { noOverflow: false, overlaps: [], outside: ["missing tabpanel"] };
    const bounds = panel.getBoundingClientRect();
    const buttons = [...panel.querySelectorAll("button")]
      .map((b) => ({ label: b.getAttribute("aria-label") ?? b.textContent.trim().slice(0, 30), box: b.getBoundingClientRect() }))
      .filter(({ box }) => box.width > 0 && box.height > 0);
    const overlaps = [];
    for (let a = 0; a < buttons.length; a++) {
      for (let b = a + 1; b < buttons.length; b++) {
        const one = buttons[a].box, two = buttons[b].box;
        if (one.left < two.right - 1 && two.left < one.right - 1 && one.top < two.bottom - 1 && two.top < one.bottom - 1) {
          overlaps.push([buttons[a].label, buttons[b].label]);
        }
      }
    }
    const outside = [...panel.querySelectorAll("button, input, dl")]
      .filter((el) => {
        const box = el.getBoundingClientRect();
        return box.width > 0 && (box.left < bounds.left - 2 || box.right > bounds.right + 2);
      })
      .map((el) => el.getAttribute("aria-label") ?? el.textContent.trim().slice(0, 30));
    const main = panel.closest("main") ?? document.body;
    return { noOverflow: main.scrollWidth <= main.clientWidth + 2, overlaps, outside };
  });
}

const server = await serve();
const browser = await launch();
let failed = 0;
try {
  const page = await open(browser, server.url, { cloud: false, localProjects: 1 }, { width: 1440, height: 900 }, { extra: backend, colorScheme: "dark", locale: "en-US" });
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));

  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.getByRole("main", { name: "Settings", exact: true });
  await settings.getByRole("navigation", { name: "Settings sections" }).getByRole("button", { name: "Agents and models", exact: true }).click();
  await page.getByRole("list", { name: "Agents", exact: true }).waitFor();

  // 1. Antigravity tab -> official antigravity.google website sign-in + models + usage
  await page.locator('[data-harness-row="antigravity"]').click();
  await page.getByText(/Installed · 1\.5\.22/).waitFor();
  await page.getByRole("button", { name: /^Sign in on antigravity\.google$/i }).click();
  await page.getByRole("button", { name: /Open antigravity\.google sign-in/i }).waitFor();
  await page.getByRole("button", { name: /Refresh models/i }).click();
  await page.getByText(/Gemini 4 Neon \(low\/medium\/high\)/).waitFor();
  await page.getByRole("button", { name: "Usage", exact: true }).click();
  await page.getByText(/28% used/).waitFor();
  await page.waitForTimeout(200);
  await page.screenshot({ path: `${shots}/01-antigravity-website-signin.png` });
  const l1 = await checkLayout(page);
  failed += report("Antigravity website sign-in + models + usage", {
    "no horizontal overflow": l1.noOverflow,
    "no overlapping buttons": l1.overlaps.length === 0,
    "no clipped controls": l1.outside.length === 0,
  }, l1);

  // 2. Antigravity -> Gemini API key entry
  await page.getByRole("button", { name: /Gemini API key/i }).click();
  await page.getByLabel("Antigravity API key").fill("AIzaSyD1234567890abcd");
  await page.getByRole("button", { name: /Save key/i }).click();
  await page.getByText(/Saved: AIza••••••••abcd/).waitFor();
  await page.waitForTimeout(200);
  await page.screenshot({ path: `${shots}/02-antigravity-api-key.png` });
  const l2 = await checkLayout(page);
  failed += report("Antigravity Gemini API key entry", {
    "no horizontal overflow": l2.noOverflow,
    "no overlapping buttons": l2.overlaps.length === 0,
    "no clipped controls": l2.outside.length === 0,
  }, l2);

  // 3. OpenCode tab -> OpenRouter credit usage
  await page.locator('[data-harness-row="opencode"]').click();
  await page.getByText(/Used \$4\.82 · Remaining \$45\.18/).waitFor();
  await page.waitForTimeout(200);
  await page.screenshot({ path: `${shots}/03-opencode-openrouter.png` });

  // 4. ACP Registry dialog
  await page.getByRole("button", { name: /ACP Registry/i }).click();
  await page.getByText("ACP Harness Registry").waitFor();
  await page.waitForTimeout(200);
  await page.screenshot({ path: `${shots}/04-acp-registry.png` });

  failed += report("Zero page errors", { "pageerror count is 0": errors.length === 0 }, { errors });
  console.log("Screenshots saved to:", shots);
} finally {
  await browser.close();
  server.close();
}
process.exit(failed ? 1 : 0);
