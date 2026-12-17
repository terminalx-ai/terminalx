#!/usr/bin/env node
// Swarm Settings visibility (decoupled from experimental.orchestratorRuns) & popover UX proof.
//
//   node scripts/webkit/pr-swarm-settings-visibility.mjs
//   PROOF_CAPTURE_ONLY=1 node scripts/webkit/pr-swarm-settings-visibility.mjs
//   WEBKIT_LAYOUT_SCREENSHOTS=<dir>
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { transformWithEsbuild } from "vite";
import { createCheckServer } from "./vite-page.mjs";
import { launch } from "./harness.mjs";

const ROOT = process.env.PROOF_ROOT || fileURLToPath(new URL("../../", import.meta.url));
const TAURI_STUB_RAW = await readFile(new URL("./tauri-stub.js", import.meta.url), "utf8");
const CAPTURE_ONLY = process.env.PROOF_CAPTURE_ONLY === "1";
const ONLY = process.env.PROOF_SCENES
  ? new Set(process.env.PROOF_SCENES.split(",").map((s) => s.trim().padStart(2, "0")))
  : null;
const THEMES = ["dark", "light"];
const NOW = Date.parse("2026-12-16T10:00:00.000Z");
const shots =
  process.env.WEBKIT_LAYOUT_SCREENSHOTS ??
  (await mkdtemp(join(tmpdir(), "terminalx-swarm-settings-vis-")));
await mkdir(shots, { recursive: true });

function check(ok, message) {
  if (ok) return true;
  if (CAPTURE_ONLY) return false;
  throw new assert.AssertionError({ message, actual: ok, expected: true, operator: "check" });
}

const TAURI_SHIM_SCRIPT = String.raw`
window.__PW_FIXTURE__ = { cloud: false, localProjects: 1, mergedCleanup: true };
${TAURI_STUB_RAW}
(() => {
  const settings = {
    requireApproval: true,
    pieceLimit: 10,
    workerMode: "bypassPermissions",
    workersPerRun: 4,
    workersAtOnce: 8,
    budgetDollars: 15,
    budgetPoints: 25,
    windowCeiling: 85,
    stallMinutes: 10,
    reviewDiffLines: 100,
    triesPerPiece: 3,
    effortCeiling: "high",
    leadTakesOver: true,
    reaskVerifier: true,
    acceptBaseFailures: true,
    leadWhenLadderEnds: true,
    resumeAfterReset: true,
    swarmCoordinatorModel: null,
    swarmWorkerModel: null,
    swarmWorkspaceMode: "inherit",
    swarmMaxMembers: 6,
    swarmEnabledByDefault: false,
    swarmDefaultWorkers: null,
    swarmDefaultTarget: null,
    routing: {},
    projects: {},
  };
  const answers = window.__PW_STUB__?.answers;
  if (!answers) return;
  answers.experimental_settings = { nativeCodex: false, orchestratorRuns: false, localVmTasks: false };
  answers.orchestrator_settings = () => structuredClone(settings);
  answers.orchestrator_settings_get = () => structuredClone(settings);
  answers.set_orchestrator_settings = (args = {}) => {
    const patch = args.patch ?? args;
    if (typeof patch.project === "string") {
      const prev = settings.projects[patch.project] || {};
      const next = { ...prev, ...patch };
      delete next.project;
      for (const k of Object.keys(next)) {
        if (next[k] === null) delete next[k];
      }
      settings.projects[patch.project] = next;
    } else {
      Object.assign(settings, patch);
    }
    return structuredClone(settings);
  };
  answers.orchestrator_settings_set = answers.set_orchestrator_settings;
  answers.list_projects = {
    projects: [{ path: "/repo/app", name: "app", kind: "git" }],
    lastSelected: "/repo/app",
  };
  answers.list_harnesses = [{ id: "claude", name: "Claude Code", available: true }];
  answers.check_agent_readiness = { state: "ready", checkedAt: null, version: null };
  answers.agent_accounts_list = { agent: "claude", accounts: [] };
  answers.work_status = { branch: "main", defaultBranch: "main" };
  answers.list_workspaces = [];
  answers.list_models = [
    { id: "claude-sonnet-4-6", label: "Sonnet 4.6", harness: "claude", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
  ];
  answers.list_slash_commands = [];
  answers.list_snippets = [];
  answers.list_swarms = [];
  answers.orchestrator_limits = { routing: {} };
  answers.tier_models = {};
})();
`;

const ENTRY = String.raw`
import '/src/styles/tokens.css';
import '/src/styles/app.css';
import { createRoot } from 'react-dom/client';
import { noteExperimentalSettings } from '/src/lib/experimentalSettings.ts';
import { bootSessions } from '/src/lib/sessions.ts';
noteExperimentalSettings({ nativeCodex: false, orchestratorRuns: false, localVmTasks: false });
const root = createRoot(document.getElementById('root'));
window.mountScene = async (name, extra) => {
  await bootSessions();
  const scene = await import(/* @vite-ignore */ '/proof-scene-' + name + '.tsx');
  scene.mount(root, extra);
  return true;
};
window.__proofReady = true;
`;

const SHARED = String.raw`
import React, { useState } from 'react';
import { TooltipProvider } from '/src/components/ui/tooltip.tsx';
import { SettingsPage } from '/src/components/settings/SettingsPage.tsx';
import { NewSessionView } from '/src/components/session/NewSessionView.tsx';

export const COMPOSER_TAB = {
  id: 'tab-proof-vis-1',
  title: 'Claude',
  harness: 'claude',
  model: 'claude-sonnet-4-6',
  permissionMode: 'default',
  status: 'idle',
  created: '2026-12-16T09:00:00.000Z',
  modified: '2026-12-16T09:00:00.000Z',
};

export function MountSettings({ initialTab, initialProjectPath }) {
  return (
    <TooltipProvider>
      <div className="bg-background text-foreground h-screen w-screen overflow-hidden">
        <SettingsPage
          onBack={() => {}}
          initialTab={initialTab}
          initialProjectPath={initialProjectPath}
        />
      </div>
    </TooltipProvider>
  );
}

export function MountNewSession() {
  return (
    <TooltipProvider>
      <div className="bg-background text-foreground h-screen w-screen overflow-hidden flex flex-col">
        <NewSessionView onCreated={() => {}} useWorktree={false} onUseWorktreeChange={() => {}} />
      </div>
    </TooltipProvider>
  );
}
`;

const SCENES = {
  models: String.raw`
import { MountSettings } from '/proof-shared.tsx';
export function mount(root) { root.render(<MountSettings initialTab="models" />); }
`,
  search: String.raw`
import { MountSettings } from '/proof-shared.tsx';
export function mount(root) { root.render(<MountSettings initialTab="general" />); }
`,
  project: String.raw`
import { MountSettings } from '/proof-shared.tsx';
export function mount(root) { root.render(<MountSettings initialTab="repositories.rootPath" initialProjectPath="/repo/app" />); }
`,
  newSession: String.raw`
import { MountNewSession } from '/proof-shared.tsx';
export function mount(root) { root.render(<MountNewSession />); }
`,
};

const modules = new Map([
  ["/proof-entry.tsx", ENTRY],
  ["/proof-shared.tsx", SHARED],
  ...Object.entries(SCENES).map(([name, source]) => [`/proof-scene-${name}.tsx`, source]),
]);

const server = await createCheckServer({
  root: ROOT,
  logLevel: "error",
  server: { host: "127.0.0.1", hmr: false },
  plugins: [
    {
      resolveId(id) {
        const bare = id.split("?")[0];
        if (modules.has(bare)) return `\0${bare}`;
      },
      async load(id) {
        if (!id.startsWith("\0/proof-")) return;
        const name = id.slice(1);
        return (
          await transformWithEsbuild(modules.get(name), name, {
            loader: "tsx",
            jsx: "automatic",
          })
        ).code;
      },
      configureServer(srv) {
        srv.middlewares.use("/proof", async (req, res, next) => {
          if (req.url !== "/" && req.url !== "" && !req.url?.startsWith("/?")) return next();
          res.setHeader("content-type", "text/html");
          res.end(
            await srv.transformIndexHtml(
              "/proof",
              '<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div><script type="module" src="/proof-entry.tsx"></script></body></html>',
            ),
          );
        });
      },
    },
  ],
});

await server.listen();
const { port } = server.httpServer.address();
const baseUrl = `http://127.0.0.1:${port}/proof`;
const browser = await launch();

const failures = [];
try {
  const cases = [
    {
      nn: "01",
      slug: "settings-models-swarm",
      entry: "models",
      readySelector: '[role="dialog"][aria-label="Settings"]',
      viewport: { width: 1024, height: 700 },
      arrangeFn: async (page) => {
        const swarmTab = page.getByRole("tab", { name: "Swarm", exact: true });
        if ((await swarmTab.count()) > 0) {
          await swarmTab.first().click();
          await page.locator('[data-testid="swarm-settings"]').waitFor({ timeout: 10_000 });
        }
      },
      assertFn: async (page) => {
        check((await page.locator('[data-testid="swarm-settings"]').count()) === 1, "expected Models -> Swarm settings section visible");
        const txt = await page.locator('[data-testid="swarm-settings"]').textContent();
        check(txt?.includes("Default Swarm mode for new sessions"), "expected Swarm defaults inside Settings -> Models -> Swarm");
      },
    },
    {
      nn: "02",
      slug: "settings-search-swarm",
      entry: "search",
      readySelector: 'input[aria-label="Search settings"]',
      viewport: { width: 1024, height: 700 },
      arrangeFn: async (page) => {
        const input = page.locator('input[aria-label="Search settings"]');
        await input.fill("swarm");
        await page.waitForTimeout(250);
      },
      assertFn: async (page) => {
        const grid = page.locator('#settings-search-results');
        check((await grid.count()) === 1, "expected settings search results for 'swarm'");
        const text = await grid.textContent();
        check(text?.includes("Default Swarm mode for new sessions"), "expected swarm.enabledByDefault in search results");
        check(text?.includes("Swarm"), "expected repositories.swarm or Swarm section in search results");
      },
    },
    {
      nn: "03",
      slug: "settings-project-swarm",
      entry: "project",
      readySelector: '[role="dialog"][aria-label="Settings"]',
      viewport: { width: 1024, height: 700 },
      arrangeFn: async (page) => {
        await page.locator('[aria-label="Cleanup"]').waitFor({ timeout: 10_000 });
        const repoSwarm = page.locator('[data-testid="repository-swarm-settings"]');
        if ((await repoSwarm.count()) > 0) {
          await repoSwarm.scrollIntoViewIfNeeded();
        }
      },
      assertFn: async (page) => {
        const repoSwarm = page.locator('[data-testid="repository-swarm-settings"]');
        check((await repoSwarm.count()) === 1, "expected Projects -> Swarm section visible without orchestratorRuns");
        const txt = await repoSwarm.textContent();
        check(txt?.includes("Run new tasks as Swarm"), "expected project Swarm toggle");
      },
    },
    {
      nn: "04",
      slug: "new-session-swarm-menu",
      entry: "newSession",
      readySelector: '[data-testid="new-session-add-context"]',
      viewport: { width: 920, height: 680 },
      arrangeFn: async (page) => {
        const menuBtn = page.locator('[data-testid="new-session-add-context"]');
        await menuBtn.waitFor({ timeout: 10_000 });
        await menuBtn.click();
        const swarmOpt = page.locator('[data-testid="new-session-option-swarm"]');
        if ((await swarmOpt.count()) > 0 || !CAPTURE_ONLY) {
          await swarmOpt.waitFor({ timeout: 10_000 });
          if ((await swarmOpt.getAttribute("aria-checked")) !== "true") {
            await swarmOpt.click();
            await page.waitForTimeout(100);
            await menuBtn.click();
            await swarmOpt.waitFor({ timeout: 10_000 });
          }
          await swarmOpt.scrollIntoViewIfNeeded();
        } else {
          const bypass = page.getByText("Bypass permissions").first();
          if ((await bypass.count()) > 0) await bypass.scrollIntoViewIfNeeded();
        }
      },
      assertFn: async (page) => {
        check((await page.locator('[data-testid="new-session-swarm-config"]').count()) === 0, "expected new-session-swarm-config removed from toolbar (#1965)");
        check((await page.locator('[data-testid="swarm-config-trigger"]').count()) === 0, "expected swarm-config-trigger removed from toolbar (#1965)");
        const swarmOpt = page.locator('[data-testid="new-session-option-swarm"]');
        check((await swarmOpt.count()) === 1, "expected Swarm mode toggle inside New Session + menu");
        check((await swarmOpt.getAttribute("aria-checked")) === "true", "expected Swarm mode active after toggle");
      },
    },
  ];

  for (const c of cases) {
    if (ONLY && !ONLY.has(c.nn)) continue;
    for (const theme of THEMES) {
      const ctx = await browser.newContext({ viewport: c.viewport, colorScheme: theme });
      const page = await ctx.newPage();
      page.on("pageerror", (err) => console.error(`PAGEERROR ${c.nn}-${theme}:`, err.message));
      await page.addInitScript(
        `(() => { const fixed = ${NOW}; const Orig = Date; class FixedDate extends Orig { constructor(...a){ super(...(a.length ? a : [fixed])); } static now(){ return fixed; } } window.Date = FixedDate; })()`,
      );
      await page.addInitScript(TAURI_SHIM_SCRIPT);
      await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => window.__proofReady === true, { timeout: 20_000 });
      await page.evaluate((t) => {
        document.documentElement.classList.toggle("dark", t === "dark");
        document.documentElement.dataset.theme = "den";
        document.documentElement.dataset.mode = t;
      }, theme);
      await page.evaluate((entry) => window.mountScene(entry), c.entry);
      if (c.readySelector) {
        await page.locator(c.readySelector).waitFor({ timeout: 20_000 });
      }
      if (c.arrangeFn) await c.arrangeFn(page);
      if (!CAPTURE_ONLY) await c.assertFn(page);
      const outPath = join(shots, `${c.nn}-${c.slug}-${theme}.png`);
      await page.screenshot({ path: outPath, animations: "disabled" });
      console.log(`${CAPTURE_ONLY ? "SHOT" : "PASS"} ${c.nn}-${c.slug}-${theme}`);
      await ctx.close();
    }
  }
} catch (err) {
  failures.push(String(err?.message ?? err));
  console.error("FAIL:", err);
} finally {
  await browser.close();
  await server.close();
}

if (failures.length > 0 && !CAPTURE_ONLY) {
  process.exit(1);
}
