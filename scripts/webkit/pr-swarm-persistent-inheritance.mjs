#!/usr/bin/env node
// Persistent Swarm task inheritance & UI proof: real-WebKit scenes in dark and light themes.
//
//   node scripts/webkit/pr-swarm-persistent-inheritance.mjs
//   PROOF_CAPTURE_ONLY=1 node scripts/webkit/pr-swarm-persistent-inheritance.mjs
//   WEBKIT_LAYOUT_SCREENSHOTS=<dir>
//   PROOF_SCENES=01,02,03
import assert from "node:assert/strict";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { transformWithEsbuild } from "vite";
import { createCheckServer } from "./vite-page.mjs";
import { launch } from "./harness.mjs";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const CAPTURE_ONLY = process.env.PROOF_CAPTURE_ONLY === "1";
const ONLY = process.env.PROOF_SCENES
  ? new Set(process.env.PROOF_SCENES.split(",").map((s) => s.trim().padStart(2, "0")))
  : null;
const THEMES = ["dark", "light"];
const NOW = Date.parse("2026-12-16T10:00:00.000Z");
const shots =
  process.env.WEBKIT_LAYOUT_SCREENSHOTS ??
  (await mkdtemp(join(tmpdir(), "terminalx-swarm-inheritance-")));
await mkdir(shots, { recursive: true });

const failures = [];
function check(ok, message) {
  if (ok) return true;
  if (CAPTURE_ONLY) return false;
  throw new assert.AssertionError({ message, actual: ok, expected: true, operator: "check" });
}

const TAURI_SHIM_SCRIPT = String.raw`
(() => {
  const created = [];
  window.__swarmCreatedCalls = created;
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
  const baseInvoke = async (cmd, args = {}) => {
    if (cmd === "orchestrator_settings" || cmd === "orchestrator_settings_get") return settings;
    if (cmd === "set_orchestrator_settings" || cmd === "orchestrator_settings_set") {
      Object.assign(settings, args.patch ?? args);
      return settings;
    }
    if (cmd === "orchestrator_limits") return { routing: {} };
    if (cmd === "tier_models") return {};
    if (cmd === "list_models") {
      return [
        { id: "claude-sonnet-4-6", label: "Sonnet 4.6", harness: "claude", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
      ];
    }
    if (cmd === "list_slash_commands") return [];
    if (cmd === "list_snippets") return [];
    if (cmd === "list_swarms") return [];
    if (cmd === "swarm_create") {
      created.push(args);
      return {
        swarmId: "swarm-proof-" + created.length,
        title: args.title || "Swarm Task",
        goal: args.goal || "Task",
        rootDir: args.rootDir || "/repo/app",
        workers: [
          {
            id: "coordinator",
            name: "coordinator",
            role: "Coordinator",
            model: args.coordinatorModel || "claude-sonnet-4-6",
            state: "waiting",
            ownedSlice: args.goal || "Task",
            machineTarget: { kind: "local", hostId: "local", label: "Local" },
            workspaceMode: "inherit",
            lastPostSeq: 0,
          },
        ],
        threads: [{ id: "general", title: "General", status: "active", createdAt: new Date(${NOW}).toISOString() }],
        messages: [],
        tasks: [],
        lastReadSeq: 0,
        createdAt: new Date(${NOW}).toISOString(),
        updatedAt: new Date(${NOW}).toISOString(),
      };
    }
    if (cmd === "plugin:event|listen") return 1;
    if (cmd === "plugin:event|unlisten") return null;
    return null;
  };
  window.__TAURI_INTERNALS__ = {
    invoke: baseInvoke,
    transformCallback: (fn) => 1,
    unregisterCallback: () => {},
    convertFileSrc: (p) => p,
  };
})();
`;

const ENTRY = String.raw`
import '/src/styles/tokens.css';
import '/src/styles/app.css';
import { createRoot } from 'react-dom/client';
const root = createRoot(document.getElementById('root'));
window.mountScene = async (name) => {
  const scene = await import(/* @vite-ignore */ '/proof-scene-' + name + '.tsx');
  scene.mount(root);
  return true;
};
window.__proofReady = true;
`;

const SHARED = String.raw`
import React, { useState } from 'react';
import { TooltipProvider } from '/src/components/ui/tooltip.tsx';
import { Composer } from '/src/components/chat/Composer.tsx';
import { SwarmBoardView } from '/src/components/orchestration/SwarmBoardView.tsx';
import { SwarmTab } from '/src/components/settings/OrchestratorSettings.tsx';

export const COMPOSER_TAB = {
  id: 'tab-proof-1',
  title: 'Claude',
  harness: 'claude',
  model: 'claude-sonnet-4-6',
  permissionMode: 'default',
  status: 'idle',
  created: '2026-12-16T09:00:00.000Z',
  modified: '2026-12-16T09:00:00.000Z',
};

export function MountComposer() {
  const [draft, setDraft] = useState('');
  const [sent, setSent] = useState([]);
  return (
    <TooltipProvider>
      <div className="bg-background text-foreground flex h-screen flex-col justify-end p-4">
        <div className="mb-3 space-y-1 text-xs text-muted-foreground" data-testid="proof-sent-log">
          {sent.map((item, idx) => (
            <div key={idx} className="rounded-lg border border-hairline bg-card px-2.5 py-1.5 text-foreground truncate">
              {item.split('\n')[0]}
            </div>
          ))}
        </div>
        <Composer
          tab={COMPOSER_TAB}
          cwd="/repo/app"
          busy={false}
          draft={draft}
          onDraftChange={setDraft}
          onSend={async (msg) => { setSent((prev) => [...prev, msg]); }}
          onStop={() => {}}
          onSetModel={() => {}}
          onSetEffort={() => {}}
          onSetMode={() => {}}
          allowSwarm
          richEditor={false}
        />
      </div>
    </TooltipProvider>
  );
}

const SWARM_STATE = {
  swarmId: 'swarm-proof-members',
  title: 'Multi-task Swarm Defaults',
  goal: 'Verify Add Worker workspace default aligns with Swarm config.',
  createdAt: '2026-12-16T09:30:00.000Z',
  updatedAt: '2026-12-16T09:59:00.000Z',
  workers: [
    {
      id: 'coordinator',
      name: 'coordinator',
      role: 'Coordinator',
      model: 'claude-sonnet-4-6',
      state: 'waiting',
      ownedSlice: 'Coordinate tasks',
      machineTarget: { kind: 'local', hostId: 'local' },
      lastPostSeq: 1,
    },
  ],
  messages: [
    { seq: 1, sender: 'coordinator', text: 'Ready for Task 2 workers.', createdAt: '2026-12-16T09:59:00.000Z' },
  ],
  threads: [],
};

export function MountBoardMembers() {
  return (
    <TooltipProvider>
      <div className="bg-background text-foreground flex h-screen flex-col overflow-hidden">
        <SwarmBoardView state={SWARM_STATE} initialTab="members" isLive hideExpandToggle onAddWorker={() => {}} />
      </div>
    </TooltipProvider>
  );
}

export function MountOrchestratorSettings() {
  return (
    <TooltipProvider>
      <div className="bg-background text-foreground h-screen overflow-y-auto p-5">
        <SwarmTab />
      </div>
    </TooltipProvider>
  );
}
`;

const SCENES = {
  composer: String.raw`
import { MountComposer } from '/proof-shared.tsx';
export function mount(root) { root.render(<MountComposer />); }
`,
  members: String.raw`
import { MountBoardMembers } from '/proof-shared.tsx';
export function mount(root) { root.render(<MountBoardMembers />); }
`,
  settings: String.raw`
import { MountOrchestratorSettings } from '/proof-shared.tsx';
export function mount(root) { root.render(<MountOrchestratorSettings />); }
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

try {
  const cases = [
    {
      nn: "01",
      slug: "composer-swarm-config",
      entry: "composer",
      readySelector: "[data-composer]",
      viewport: { width: 760, height: 520 },
      arrangeFn: async (page) => {
        const trigger = page.locator('[data-testid="swarm-config-trigger"]');
        check((await trigger.count()) === 0, "expected swarm-config-trigger hidden by default when Swarm is off");
        const menuBtn = page.locator('[data-testid="composer-options-menu"]');
        if ((await menuBtn.count()) > 0) {
          await menuBtn.click();
          const swarmOpt = page.locator('[data-testid="composer-option-swarm"]');
          if ((await swarmOpt.count()) > 0 || !CAPTURE_ONLY) {
            await swarmOpt.waitFor({ timeout: 5_000 });
            await swarmOpt.click();
          } else {
            await page.keyboard.press("Escape");
          }
        }
        if ((await trigger.count()) > 0) {
          await trigger.click();
          const toggle = page.locator('[data-testid="swarm-config-enabled-switch"]');
          await toggle.waitFor({ timeout: 10_000 });
          if ((await toggle.getAttribute("aria-checked")) !== "true") {
            await toggle.click();
          }
          await page.locator('[data-testid="swarm-config-workers"]').selectOption("3");
          await page.locator('[data-testid="swarm-config-workspace"]').selectOption("branch");
          // Close briefly to send a plain-text Task 2, then re-open popover so the UI state is clearly visible in the shot
          await trigger.click();
          const box = page.locator("[data-composer]");
          await box.fill("Refactor billing invoice exporter");
          await box.press("Enter");
          await page.locator('[data-testid="proof-sent-log"] > div').first().waitFor({ timeout: 10_000 });
          await trigger.click();
          await page.locator('[data-testid="swarm-config-enabled-switch"]').waitFor({ timeout: 10_000 });
        }
      },
      assertFn: async (page) => {
        const trigger = page.locator('[data-testid="swarm-config-trigger"]');
        check((await trigger.count()) === 1, "expected swarm-config-trigger in composer toolbar");
        check((await trigger.getAttribute("aria-pressed")) === "true", "expected sticky Swarm enabled");
        const sent = await page.locator('[data-testid="proof-sent-log"]').textContent();
        check(sent?.includes("@coordinator"), "expected plain-text Task 2 to launch as Swarm coordinator prompt");
        const createdCount = await page.evaluate(() => window.__swarmCreatedCalls?.length ?? 0);
        check(createdCount === 1, `expected swarm_create to run once for plain-text sticky prompt, got ${createdCount}`);
        const noHOverflow = await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
        check(noHOverflow, "expected zero horizontal overflow in composer view");
      },
    },
    {
      nn: "02",
      slug: "swarm-add-worker-default",
      entry: "members",
      readySelector: '[data-testid="swarm-board-view"]',
      viewport: { width: 540, height: 520 },
      arrangeFn: async (page) => {
        await page.locator('[data-testid="swarm-add-worker-toggle"]').click();
        await page.locator('[data-testid="swarm-add-worker-workspace"]').waitFor({ timeout: 10_000 });
      },
      assertFn: async (page) => {
        const val = await page.locator('[data-testid="swarm-add-worker-workspace"]').inputValue();
        check(val === "inherit", `expected Add Worker workspace default to be 'inherit', got '${val}'`);
      },
    },
    {
      nn: "03",
      slug: "orchestrator-swarm-defaults",
      entry: "settings",
      readySelector: '[data-testid="swarm-settings"]',
      viewport: { width: 760, height: 640 },
      arrangeFn: async (page) => {
        const swarmGroup = page.locator('[role="group"][aria-label="Swarm"]');
        await swarmGroup.waitFor({ timeout: 10_000 });
        await swarmGroup.scrollIntoViewIfNeeded();
      },
      assertFn: async (page) => {
        const swarmGroup = page.locator('[role="group"][aria-label="Swarm"]');
        const text = await swarmGroup.textContent();
        check(text?.includes("Default Swarm mode for new sessions"), "expected Swarm default toggle setting");
        check(text?.includes("Default worker count"), "expected Swarm default worker count setting");
        const workspaceVal = await swarmGroup.locator('select[aria-label="Default worker workspace"]').inputValue();
        check(workspaceVal === "inherit", `expected workspace default 'inherit', got '${workspaceVal}'`);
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
        document.documentElement.dataset.theme = t;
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
