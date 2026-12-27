#!/usr/bin/env node
// PRO-399: first run in the built app, in WebKit, dark and light at 1440 wide.
// The three numbered steps (an agent, a project, permissions) in both of their
// states, "Create a project" and the runtime-failed dialog: what each shows,
// where it sits, and that none of their text is under 12px. Synthetic bridge
// only; nothing is installed and nothing is created on disk.
// SHOTS=<dir> also saves a screenshot of each state.
// pnpm build && node scripts/webkit/first-run.mjs
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { launch, open, report, serve } from "./harness.mjs";

const shots = process.env.SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const viewport = { width: 1440, height: 900 };

const agents = (available) => [
  { id: "codex", name: "Codex", binary: "codex", available, installable: true, installHint: "npm i -g @openai/codex", installUrl: "https://example.com/codex" },
  { id: "claude", name: "Claude Code", binary: "claude", available, installable: true, installHint: "npm i -g @anthropic-ai/claude-code", installUrl: "https://example.com/claude" },
];
const bridge = (available, prefs) => `
  localStorage.setItem('raccoon.prefs', JSON.stringify(${JSON.stringify(prefs)}));
  const answers = window.__PW_STUB__.answers;
  answers["plugin:app|name"] = "TerminalX";
  answers.list_harnesses = ${JSON.stringify(agents(available))};
  answers.agent_setup_running = null;
  window.__PROBES__ = [];
  answers.check_agent_readiness = ({ harness }) => (window.__PROBES__.push(harness), ${available})
    ? { state: "ready", checkedAt: new Date().toISOString(), version: harness === "claude" ? "2.1.318" : "0.166.0", account: "demo@example.com" }
    : { state: "missing", checkedAt: new Date().toISOString(), version: null };
  Object.assign(answers, {
    "plugin:path|resolve_directory": "/Users/demo",
    project_start_defaults: ({ parent }) => ({ projectsDir: parent ?? "/Users/demo/TerminalX/Projects", suggestedName: "tx-review-lab" }),
    project_templates: () => [
      { id: "empty", name: "Empty", description: "A README, a .gitignore and nothing else", builtIn: true },
      { id: "vite-react", name: "Vite + React", description: "TypeScript, Tailwind and Vitest", builtIn: true },
      { id: "agent-starter", name: "Agent starter", description: "CLAUDE.md, AGENTS.md, setup and test scripts", builtIn: true },
    ],
  });`;

/** Every piece of visible text under `locator` that is drawn smaller than 12px. */
const small = (locator) => locator.evaluate((root) => {
  const found = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let text = walker.nextNode(); text; text = walker.nextNode()) {
    const words = text.textContent.trim();
    const element = text.parentElement;
    if (!words || !element) continue;
    const style = getComputedStyle(element);
    const box = element.getBoundingClientRect();
    if (style.display === "none" || style.visibility === "hidden" || !box.width || !box.height) continue;
    const size = parseFloat(style.fontSize);
    if (size < 12) found.push(`${size}px "${words.slice(0, 40)}"`);
  }
  return found;
});
const box = async (locator) => (await locator.boundingBox()) ?? { x: 0, y: 0, width: 0, height: 0 };

const server = await serve();
let browser;
let failures = 0;
try {
  browser = await launch();
  for (const colorScheme of ["dark", "light"]) {
    // The setup guide was skipped: these are about Home. The guide itself comes first, below.
    const prefs = { sidebarOpen: false, theme: colorScheme, onboardingStatus: "dismissed" };
    const shoot = async (page, name) => {
      if (shots) await page.screenshot({ path: join(shots, `${name}-${colorScheme}.png`), animations: "disabled" });
    };

    // 0. The setup guide, from nothing installed and from an agent that is ready: one step open, one solid button.
    for (const ready of [false, true]) {
      const page = await open(browser, server.url, { cloud: false, localProjects: 0 }, viewport, { colorScheme, extra: bridge(ready, { ...prefs, onboardingStatus: "pending" }) });
      const guide = page.getByTestId("setup-guide-page");
      await guide.getByRole("heading", { level: 1, name: "Set up TerminalX" }).waitFor();
      await guide.locator("[aria-current='step']").filter({ hasText: ready ? "Add a project" : "Choose an agent" }).waitFor();
      await page.waitForTimeout(400);
      failures += report(`${colorScheme} setup guide, ${ready ? "agent ready" : "nothing installed"}`, {
        "one step is open": (await guide.locator("[aria-current='step']").count()) === 1,
        "one solid button in it": (await guide.locator("[aria-current='step'] .tx-control-solid").count()) === 1,
        "no text under 12px": (await small(guide)).length === 0,
        "no sideways scroll": await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
      }, await small(guide));
      await shoot(page, `00-setup-guide-${ready ? "ready" : "empty"}`);
      await guide.getByTestId("setup-skip").click();
      await page.getByTestId("home-emblem").waitFor();
      await page.getByTestId("start-setup-guide-btn").click();
      await page.getByTestId("setup-guide-dialog").waitFor();
      await page.close();
    }

    // 1. Unified first-run Home / Start screen with no agents installed yet.
    {
      const page = await open(browser, server.url, { cloud: false, localProjects: 0 }, viewport, { colorScheme, extra: bridge(false, prefs) });
      const start = page.getByTestId("start-screen");
      const heading = start.getByRole("heading", { level: 1, name: "What should we build today?" });
      await heading.waitFor();
      await page.evaluate(() => document.fonts.ready);
      const title = await box(heading);
      const emblem = await box(start.getByTestId("home-emblem"));
      const projectChip = start.getByTestId("project-chip");
      await projectChip.waitFor();
      failures += report(`${colorScheme} first run, no agent`, {
        "the unified Home emblem and heading render centered": emblem.width > 0 && title.width > 0 && title.y >= emblem.y + emblem.height - 2,
        "the project tray pill offers Add project": (await projectChip.textContent()).includes("Add project"),
        "the composer prompt is ready": (await start.locator("textarea[data-new-session-prompt]").count()) === 1,
        "no text under 12px": (await small(start)).length === 0,
        "no sideways scroll": await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
      }, { title, emblem, small: await small(start) });
      await shoot(page, "01-agent-setup");
      await page.close();
    }

    // 2. Agents ready: the permission choice saves and Bypass warns; Create a project dialog opens from project chip.
    {
      const page = await open(browser, server.url, { cloud: false, localProjects: 0 }, viewport, { colorScheme, extra: bridge(true, prefs) });
      const start = page.getByTestId("start-screen");
      await start.getByRole("heading", { level: 1, name: "What should we build today?" }).waitFor();
      await page.evaluate(() => document.fonts.ready);
      failures += report(`${colorScheme} first run, agents ready`, {
        "the unified Home emblem and composer render": (await start.getByTestId("home-emblem").isVisible()) && (await start.locator("[data-composer-box]").isVisible()),
        // Home checks every installed agent before it picks the one a new chat starts with (`useAgentReadinessList`).
        "Home asked about every installed agent": await page.waitForFunction(() => [...new Set(window.__PROBES__)].sort().join() === "claude,codex", null, { timeout: 5000 }).then(() => true, () => false),
        "no text under 12px": (await small(start)).length === 0,
        "no sideways scroll": await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
      }, { probes: await page.evaluate(() => window.__PROBES__), small: await small(start) });
      await shoot(page, "02-agents-ready");

      const pickMode = async (name) => {
        await start.getByTestId("new-session-permission-mode").click();
        await page.getByRole("menuitemradio", { name }).click();
      };
      await pickMode(/^Auto/);
      await page.waitForFunction(() => JSON.parse(localStorage.getItem("raccoon.prefs") ?? "{}").lastMode === "auto");
      failures += report(`${colorScheme} permission choice`, {
        "the pick is the mode new chats start in": await page.evaluate(() => JSON.parse(localStorage.getItem("raccoon.prefs")).lastMode === "auto"),
      });

      // Bypass is warned about in the terms of the agent a new chat starts with. Both agents are ready and
      // the saved one (`lastAgent`, Claude Code by default) is the second in the list, so the warning is
      // Claude Code's and names its flag, not the first-listed Codex's.
      await pickMode(/^Full access/);
      const warning = page.getByRole("dialog", { name: /run without asking\?/ });
      await warning.waitFor();
      const warned = await warning.textContent();
      await warning.getByRole("button", { name: "Cancel" }).click();
      await warning.waitFor({ state: "detached" });
      failures += report(`${colorScheme} Bypass warning`, {
        "it names the agent a new chat starts with (the saved one)": warned.includes("Let Claude Code run without asking?"),
        "and that agent's flag, not another's": warned.includes("--dangerously-skip-permissions") && !warned.includes("--dangerously-bypass-approvals-and-sandbox"),
        "backing out keeps the mode": await page.evaluate(() => JSON.parse(localStorage.getItem("raccoon.prefs")).lastMode === "auto"),
      }, warned);
      await page.keyboard.press("Escape");

      // 3. Create a project, from the project tray dropdown.
      await start.getByTestId("project-chip").click();
      await page.getByRole("menuitem", { name: "Quick start…" }).click();
      const dialog = page.getByTestId("start-quick-dialog");
      await dialog.getByRole("radiogroup", { name: "Template" }).waitFor();
      await page.waitForFunction(() => document.querySelector("#start-quick-name")?.value === "tx-review-lab");
      failures += report(`${colorScheme} create a project`, {
        "no text under 12px": (await small(dialog)).length === 0,
        "it leads to the templates in Settings": (await dialog.getByRole("button", { name: "Add your own templates in Settings", exact: true }).count()) === 1,
      }, await small(dialog));
      await shoot(page, "04-create-a-project");
      await page.close();
    }

    // 4. The runtime that failed to start, with the real log path.
    {
      const startFailed = {
        process: "terminalx-serve", code: 78, signal: null, ranMs: 412,
        error: "terminalx-serve: open the state directory: Permission denied (os error 13)",
        log: "/Users/someone/Library/Logs/com.terminalx.next/runtime.log",
        at: Date.UTC(2026, 10, 11, 9, 41, 12), app: "0.2.30", os: "macOS 26.1 (25B78)",
      };
      const extra = `
        localStorage.setItem('raccoon.prefs', JSON.stringify(${JSON.stringify(prefs)}));
        window.__PW_STUB__.answers.local_runtime_status = ${JSON.stringify({ state: "unavailable", message: "Could not connect to the background runtime", startFailed })};`;
      const page = await open(browser, server.url, { cloud: false, localProjects: 1, localSession: true }, viewport, { colorScheme, extra });
      const dialog = page.getByRole("dialog", { name: "TerminalX couldn't start its agent runtime" });
      await dialog.waitFor();
      await page.evaluate(() => document.fonts.ready);
      const path = dialog.getByTestId("runtime-log-path");
      const note = dialog.getByText("· logs can include file paths and branch names");
      const [pathBox, noteBox, dialogBox] = [await box(path), await box(note), await box(dialog)];
      failures += report(`${colorScheme} runtime failed to start`, {
        "no text under 12px": (await small(dialog)).length === 0,
        "the log footer is one line": Math.abs(pathBox.y - noteBox.y) < 4 && noteBox.height < 24 && pathBox.height < 24,
        "the note stays inside the dialog": noteBox.x + noteBox.width <= dialogBox.x + dialogBox.width,
        "the log's file name shows, and the whole path is kept": (await path.textContent()) === "~/Library/Logs/com.terminalx.next/runtime.log" && (await path.getAttribute("title")) === "~/Library/Logs/com.terminalx.next/runtime.log",
      }, { pathBox, noteBox, dialogBox, small: await small(dialog) });
      await shoot(page, "05-runtime-failed");
      await page.close();
    }
  }
} finally {
  await browser?.close();
  server.close();
}
if (failures) {
  console.error(`${failures} check(s) failed`);
  process.exit(1);
}
