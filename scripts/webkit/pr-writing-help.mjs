#!/usr/bin/env node
// Writing help (P9): real-WebKit suite that tests and screenshots Settings Writing group,
// composer options menu, AI Editor dialog (idle, loading, result with per-change review, error)
// and narrow composer in Dark and Light themes.
//
//   node scripts/webkit/pr-writing-help.mjs                      assertions on; any failure exits non-zero
//   PROOF_CAPTURE_ONLY=1 node scripts/webkit/pr-writing-help.mjs  screenshots only (for untouched origin/main)
//   WEBKIT_LAYOUT_SCREENSHOTS=<dir>                               where captures go
//   PROOF_SCENES=01,03                                            run only these scenes
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { transformWithEsbuild } from "vite";
import { createCheckServer } from "./vite-page.mjs";
import { launch } from "./harness.mjs";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const CAPTURE_ONLY = process.env.PROOF_CAPTURE_ONLY?.trim() === "1";
const ONLY = process.env.PROOF_SCENES?.trim() ? new Set(process.env.PROOF_SCENES.trim().split(",").map((s) => s.trim().padStart(2, "0"))) : null;
const THEMES = ["dark", "light"];
const NOW = Date.parse("2026-12-01T10:00:00.000Z");
const shots = process.env.WEBKIT_LAYOUT_SCREENSHOTS?.trim() || await mkdtemp(join(tmpdir(), "terminalx-writing-help-"));
await mkdir(shots, { recursive: true });
const stubSource = await readFile(new URL("./tauri-stub.js", import.meta.url), "utf8");

const failures = [];
function check(ok, message) {
  if (ok) return true;
  if (CAPTURE_ONLY) return false;
  throw new assert.AssertionError({ message, actual: ok, expected: true, operator: "check" });
}
async function need(locator, what, timeout = 20_000) {
  try {
    await locator.first().waitFor({ timeout });
    return true;
  } catch {
    if (CAPTURE_ONLY) {
      console.log(`  note: ${what} not found`);
      return false;
    }
    throw new Error(`${what} not found`);
  }
}
async function shot(page, nn, slug, theme, options = {}) {
  await page.evaluate(() => document.fonts.ready).catch(() => {});
  const path = join(shots, `${nn}-${slug}-${theme}.png`);
  await page.screenshot({ path, animations: "disabled", ...options });
  return path;
}

const results = [];
async function scene(nn, slug, fn) {
  if (ONLY && !ONLY.has(nn)) return;
  const name = `${nn}-${slug}`;
  const problems = [];
  for (const theme of THEMES) {
    try {
      await fn(theme);
    } catch (error) {
      problems.push(`${theme}: ${String(error?.message ?? error).split("\n")[0]}`);
    }
  }
  if (problems.length && CAPTURE_ONLY) {
    console.log(`SKIP ${name}: ${problems.join("; ")}`);
    results.push({ name, state: "skip" });
  } else if (problems.length) {
    console.log(`FAIL ${name}: ${problems.join("; ")}`);
    failures.push(name);
    results.push({ name, state: "fail" });
  } else {
    console.log(`${CAPTURE_ONLY ? "DONE" : "PASS"} ${name}`);
    results.push({ name, state: "pass" });
  }
}

const SHARED = String.raw`
import React from 'react';
import { TooltipProvider } from '/src/components/ui/tooltip.tsx';
export const Frame = ({ width = '100%', padding = 24, children }) => (
  <TooltipProvider>
    <div className="bg-chat text-foreground" style={{ height: '100vh', overflowY: 'auto', padding, boxSizing: 'border-box' }}>
      <div style={{ width, maxWidth: '100%', margin: '0 auto' }}>{children}</div>
    </div>
  </TooltipProvider>
);
`;

const SCENES = {
  settings: String.raw`
import React from 'react';
import { GeneralTab } from '/src/components/settings/SettingsSections.tsx';
import { setPrefs } from '/src/lib/prefs.ts';
import { Frame } from '/proof-shared.tsx';
export function mount(root) {
  setPrefs({ autocorrect: false, aiEditor: true });
  root.render(
    <Frame width="680px">
      <div data-testid="settings-general-wrap" className="space-y-4">
        <GeneralTab />
      </div>
    </Frame>
  );
}
`,
  menu: String.raw`
import React from 'react';
import { ComposerOptionsMenu } from '/src/components/chat/ComposerOptionsMenu.tsx';
import { Frame } from '/proof-shared.tsx';
export function mount(root) {
  root.render(
    <Frame width="420px">
      <div style={{ paddingTop: 340, display: 'flex', justifyContent: 'flex-start' }}>
        <ComposerOptionsMenu
          autocorrect={false}
          onToggleAutocorrect={() => {}}
          onOpenAiEditor={() => {}}
          onAttachFiles={() => {}}
          onSlashCommand={() => {}}
          onMentionFile={() => {}}
          onSearchHistory={() => {}}
          historySearchShortcut="Ctrl+R"
        />
      </div>
    </Frame>
  );
}
`,
  dialog: String.raw`
import React, { useState } from 'react';
import { ComposerAiEditor } from '/src/components/chat/ComposerAiEditor.tsx';
import { Frame } from '/proof-shared.tsx';

function Harness({ mode = 'idle', width = '640px' }) {
  const [open, setOpen] = useState(true);
  const [draft, setDraft] = useState('pls chek teh flag --dry-run in src/app.ts and update usePromptTextProps');
  const backend = {
    modelLabel: 'Claude Haiku',
    providerName: 'Anthropic (via Claude Code)',
    run: () => {
      if (mode === 'loading') return new Promise(() => {});
      if (mode === 'error') return Promise.reject('Sign in to Claude Code to use the AI Editor.');
      return Promise.resolve('Please check the flag --dry-run in src/app.ts and update usePromptTextProps.');
    },
    cancel: () => {},
  };
  return (
    <Frame width={width} padding={width === '360px' ? 12 : 24}>
      <div style={{ paddingTop: 380, display: 'flex', justifyContent: 'flex-end' }}>
        <ComposerAiEditor
          draft={draft}
          backend={backend}
          disabled={false}
          reason={null}
          open={open}
          onOpenChange={setOpen}
          onApply={(text) => setDraft(text)}
          onApplyAndSend={(text) => setDraft(text)}
          canSend
        />
      </div>
    </Frame>
  );
}

export function mount(root, opts = {}) {
  root.render(<Harness mode={opts.mode} width={opts.width} />);
}
`,
};

const ENTRY = String.raw`
import { createRoot } from 'react-dom/client';
import '/src/styles/app.css';
const html = document.documentElement;
html.setAttribute('data-theme', 'den');
html.setAttribute('data-mode', matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
const root = createRoot(document.getElementById('root'));
window.mountScene = async (name, options = {}) => {
  const scene = await import(/* @vite-ignore */ '/proof-scene-' + name + '.tsx');
  scene.mount(root, options);
  return true;
};
window.__proofReady = true;
`;

const modules = new Map([
  ["/proof-entry.tsx", ENTRY],
  ["/proof-shared.tsx", SHARED],
  ...Object.entries(SCENES).map(([name, source]) => [`/proof-scene-${name}.tsx`, source]),
]);

let viteServer;
async function componentServer() {
  if (viteServer) return viteServer;
  viteServer = await createCheckServer({
    root: ROOT,
    logLevel: "error",
    server: { host: "127.0.0.1", hmr: false },
    plugins: [{
      resolveId(id) {
        const bare = id.split("?")[0];
        if (modules.has(bare)) return `\0${bare}`;
      },
      async load(id) {
        if (!id.startsWith("\0/proof-")) return;
        const name = id.slice(1);
        return (await transformWithEsbuild(modules.get(name), name, { loader: "tsx", jsx: "automatic" })).code;
      },
      configureServer(server) {
        server.middlewares.use("/proof", async (req, res, next) => {
          if (req.url !== "/" && req.url !== "" && !req.url?.startsWith("/?")) return next();
          res.setHeader("content-type", "text/html");
          res.end(await server.transformIndexHtml("/proof", '<div id="root"></div><script type="module" src="/proof-entry.tsx"></script>'));
        });
      },
    }],
  });
  await viteServer.listen();
  return viteServer;
}

async function mountScene(browser, name, theme, { viewport = { width: 900, height: 760 }, options = {} } = {}) {
  const server = await componentServer();
  const page = await browser.newPage({ viewport, colorScheme: theme });
  page.setDefaultTimeout(20_000);
  await page.clock.setFixedTime(NOW);
  await page.addInitScript(`window.__PW_FIXTURE__ = { cloud: false, localProjects: 0 };\n${stubSource}`);
  await page.addInitScript((mode) => {
    localStorage.setItem("raccoon.mode", mode);
    localStorage.setItem("raccoon.prefs", JSON.stringify({ animations: true }));
  }, theme);
  await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/proof`, { timeout: 240_000, waitUntil: "commit" });
  await page.waitForFunction(() => window.__proofReady === true, null, { timeout: 240_000 });
  await page.evaluate(([sceneName, opts]) => window.mountScene(sceneName, opts), [name, options]);
  return page;
}

const browser = await launch();
try {
  // 01: Settings > General > Writing group
  await scene("01", "settings-writing", async (theme) => {
    const page = await mountScene(browser, "settings", theme, { viewport: { width: 820, height: 760 } });
    try {
      const target = page.locator('[data-setting-id="general.autocorrect"]');
      await need(target, "general.autocorrect row");
      await target.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
      await page.waitForTimeout(150);
      await shot(page, "01", "settings-writing", theme);
      check(await page.getByRole("heading", { name: "Writing" }).count() >= 1 || await page.getByText("Writing", { exact: true }).count() >= 1, "Writing group heading is visible");
      check(await page.getByText("Spell check while typing").count() >= 1, "Spell check while typing label is visible");
      check(await page.getByText("AI Editor model").count() >= 1, "AI Editor model setting is visible");
      check(await page.getByText("English variant").count() >= 1, "English variant setting is visible");
    } finally {
      await page.close();
    }
  });

  // 02: Composer + options menu with Writing section
  await scene("02", "composer-menu", async (theme) => {
    const page = await mountScene(browser, "menu", theme, { viewport: { width: 520, height: 520 } });
    try {
      const trigger = page.getByTestId("composer-options-menu");
      await need(trigger, "composer options menu trigger");
      await trigger.click();
      const popover = page.getByTestId("composer-plus-popover");
      await need(popover, "composer options popover");
      await page.waitForTimeout(100);
      await shot(page, "02", "composer-menu", theme);
      check(await popover.getByText("Writing", { exact: true }).count() >= 1, "Writing section header in composer menu");
      check(await popover.getByText("Spell check while typing").count() >= 1, "Spell check while typing row in composer menu");
    } finally {
      await page.close();
    }
  });

  // 03: AI Editor dialog idle (initial focus on Check my text, model/provider shown)
  await scene("03", "ai-editor-idle", async (theme) => {
    const page = await mountScene(browser, "dialog", theme, { viewport: { width: 720, height: 560 }, options: { mode: "idle" } });
    try {
      const panel = page.getByTestId("ai-editor-panel");
      await need(panel, "ai editor panel");
      await page.waitForTimeout(120);
      await shot(page, "03", "ai-editor-idle", theme);
      const focusedTestId = await page.evaluate(() => document.activeElement?.getAttribute("data-testid"));
      check(focusedTestId === "ai-editor-run", `initial focus should be on Check my text (got ${focusedTestId})`);
      check((await panel.innerText()).includes("Claude Haiku"), "shows writing model");
    } finally {
      await page.close();
    }
  });

  // 04: AI Editor dialog loading with Cancel
  await scene("04", "ai-editor-loading", async (theme) => {
    const page = await mountScene(browser, "dialog", theme, { viewport: { width: 720, height: 560 }, options: { mode: "loading" } });
    try {
      const panel = page.getByTestId("ai-editor-panel");
      await need(panel, "ai editor panel");
      await page.getByTestId("ai-editor-run").click();
      await need(panel.getByRole("button", { name: "Cancel" }), "Cancel button");
      await page.waitForTimeout(100);
      await shot(page, "04", "ai-editor-loading", theme);
    } finally {
      await page.close();
    }
  });

  // 05: AI Editor dialog result with per-change review
  await scene("05", "ai-editor-result", async (theme) => {
    const page = await mountScene(browser, "dialog", theme, { viewport: { width: 720, height: 560 }, options: { mode: "result" } });
    try {
      const panel = page.getByTestId("ai-editor-panel");
      await need(panel, "ai editor panel");
      await page.getByTestId("ai-editor-run").click();
      await need(panel.getByTestId("ai-editor-diff"), "ai editor diff");
      await page.waitForTimeout(100);
      await shot(page, "05", "ai-editor-result", theme);
      check(await panel.getByTestId("ai-editor-accept-all").count() >= 1, "Accept all button present");
      check(await panel.locator("[data-testid^='ai-editor-reject-']").count() >= 1, "per-change reject controls present");
      check(await panel.locator(".sr-only").filter({ hasText: /removed|added/i }).count() >= 1, "screen reader added/removed labels present");
    } finally {
      await page.close();
    }
  });

  // 06: AI Editor dialog error with Retry
  await scene("06", "ai-editor-error", async (theme) => {
    const page = await mountScene(browser, "dialog", theme, { viewport: { width: 720, height: 560 }, options: { mode: "error" } });
    try {
      const panel = page.getByTestId("ai-editor-panel");
      await need(panel, "ai editor panel");
      await page.getByTestId("ai-editor-run").click();
      await need(panel.getByText(/Sign in to Claude Code/i), "error message");
      await page.waitForTimeout(100);
      await shot(page, "06", "ai-editor-error", theme);
      check(await panel.getByRole("button", { name: "Retry" }).count() >= 1, "Retry button shown on error");
    } finally {
      await page.close();
    }
  });

  // 07: Narrow composer (360px) with AI Editor dialog open
  await scene("07", "ai-editor-narrow", async (theme) => {
    const page = await mountScene(browser, "dialog", theme, { viewport: { width: 360, height: 560 }, options: { mode: "result", width: "360px" } });
    try {
      const panel = page.getByTestId("ai-editor-panel");
      await need(panel, "ai editor panel");
      await page.getByTestId("ai-editor-run").click();
      await need(panel.getByTestId("ai-editor-diff"), "ai editor diff");
      await page.waitForTimeout(100);
      await shot(page, "07", "ai-editor-narrow", theme);
      const box = await panel.boundingBox();
      check(!!box && box.x >= 0 && box.x + box.width <= 361, `narrow dialog fits inside 360px viewport (got ${JSON.stringify(box)})`);
    } finally {
      await page.close();
    }
  });
} finally {
  await browser.close();
  await viteServer?.close();
}

console.log(`Screenshots: ${shots}`);
if (failures.length) {
  console.error(`Failed scenes: ${failures.join(", ")}`);
  process.exit(1);
}
