#!/usr/bin/env node
// Batch A proof: Multi-Run History Switcher + Server-Backed Sticky Config Sync in real WebKit.
//
//   node scripts/webkit/pr-swarm-batch-a.mjs
//   PROOF_CAPTURE_ONLY=1 PROOF_ROOT=<baseline> node scripts/webkit/pr-swarm-batch-a.mjs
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
const THEMES = ["dark", "light"];
const NOW = Date.parse("2026-12-16T12:00:00.000Z");
const shots =
  process.env.WEBKIT_LAYOUT_SCREENSHOTS ??
  (await mkdtemp(join(tmpdir(), "terminalx-swarm-batch-a-")));
await mkdir(shots, { recursive: true });

function check(ok, message) {
  if (ok) return true;
  if (CAPTURE_ONLY) return false;
  throw new assert.AssertionError({ message, actual: ok, expected: true, operator: "check" });
}

const TAURI_SHIM_SCRIPT = String.raw`
window.__PW_FIXTURE__ = { cloud: false, localProjects: 1 };
${TAURI_STUB_RAW}
(() => {
  const answers = window.__PW_STUB__?.answers;
  if (!answers) return;
  answers.experimental_settings = { nativeCodex: false, orchestratorRuns: false, localVmTasks: false };
  const orch = {
    requireApproval: true, pieceLimit: 10, workerMode: "bypassPermissions",
    workersPerRun: 4, workersAtOnce: 8, budgetDollars: 15, budgetPoints: 25,
    windowCeiling: 85, stallMinutes: 10, reviewDiffLines: 100, triesPerPiece: 3,
    effortCeiling: "high", leadTakesOver: true, reaskVerifier: true,
    acceptBaseFailures: true, leadWhenLadderEnds: true, resumeAfterReset: true,
    swarmCoordinatorModel: null, swarmWorkerModel: null, swarmWorkspaceMode: "inherit",
    swarmMaxMembers: 6, swarmEnabledByDefault: false, swarmDefaultWorkers: null,
    swarmDefaultTarget: null, routing: {}, projects: {},
  };
  const stickyStore = {
    "tab:tab-proof-sticky": {
      enabled: true,
      workers: 4,
      workspaceMode: "branch",
    },
  };
  const task1 = {
    swarmId: "swarm-task-1",
    title: "Fix sidebar badge spacing",
    goal: "Fix sidebar badge spacing and tooltip truncation",
    rootDir: "/repo/app",
    supersededBy: "swarm-task-2",
    createdAt: "2026-12-16T10:00:00.000Z",
    updatedAt: "2026-12-16T10:15:00.000Z",
    lastReadSeq: 2,
    threads: [{ id: "general", title: "Task 1", status: "done", createdAt: "2026-12-16T10:00:00.000Z" }],
    tasks: [],
    workers: [
      { id: "coordinator", name: "coordinator", role: "Coordinator", model: "claude-sonnet-4-6", state: "waiting", ownedSlice: "Task 1", machineTarget: { kind: "local", hostId: "local", label: "Local" }, workspaceMode: "inherit", lastPostSeq: 1 },
      { id: "ui-fixer", name: "ui-fixer", role: "UI polish", model: "claude-sonnet-4-6", state: "waiting", ownedSlice: "Sidebar CSS", machineTarget: { kind: "local", hostId: "local", label: "Local" }, workspaceMode: "share", lastPostSeq: 2 },
    ],
    messages: [
      { seq: 1, sender: "coordinator", text: "@ui-fixer Fix sidebar spacing.", createdAt: "2026-12-16T10:01:00.000Z" },
      { seq: 2, sender: "ui-fixer", text: "@coordinator [done] Fixed badge gap & truncation.", createdAt: "2026-12-16T10:14:00.000Z" },
    ],
  };
  const task2 = {
    swarmId: "swarm-task-2",
    title: "Add billing CSV export",
    goal: "Export billing usage CSV with date-range filtering",
    rootDir: "/repo/app",
    supersededBy: null,
    createdAt: "2026-12-16T11:30:00.000Z",
    updatedAt: "2026-12-16T11:55:00.000Z",
    lastReadSeq: 1,
    threads: [{ id: "general", title: "Task 2", status: "active", createdAt: "2026-12-16T11:30:00.000Z" }],
    tasks: [],
    workers: [
      { id: "coordinator", name: "coordinator", role: "Coordinator", model: "claude-sonnet-4-6", state: "working", ownedSlice: "Task 2", machineTarget: { kind: "local", hostId: "local", label: "Local" }, workspaceMode: "inherit", lastPostSeq: 1 },
    ],
    messages: [
      { seq: 1, sender: "coordinator", text: "Scoping CSV exporter.", createdAt: "2026-12-16T11:31:00.000Z" },
    ],
  };
  answers.orchestrator_settings = () => structuredClone(orch);
  answers.set_orchestrator_settings = () => structuredClone(orch);
  answers.orchestrator_limits = { routing: {} };
  answers.tier_models = {};
  answers.list_models = [{ id: "claude-sonnet-4-6", label: "Sonnet 4.6", harness: "claude", efforts: ["low", "medium", "high"], defaultEffort: "medium" }];
  answers.list_slash_commands = [];
  answers.list_snippets = [];
  answers.list_swarms = [];
  answers.swarm_list = () => [
    { swarmId: task1.swarmId, title: task1.title, goal: task1.goal, rootDir: task1.rootDir, workerCount: 2, activeWorkerCount: 0, messageCount: 2, latestSeq: 2, supersededBy: task1.supersededBy, createdAt: task1.createdAt, updatedAt: task1.updatedAt },
    { swarmId: task2.swarmId, title: task2.title, goal: task2.goal, rootDir: task2.rootDir, workerCount: 1, activeWorkerCount: 1, messageCount: 1, latestSeq: 1, supersededBy: null, createdAt: task2.createdAt, updatedAt: task2.updatedAt },
  ];
  answers.swarm_get_snapshot = ({ swarmId } = {}) => structuredClone(swarmId === "swarm-task-1" ? task1 : task2);
  answers.swarm_get_sticky = ({ scopeKey } = {}) => structuredClone(stickyStore[scopeKey] || {});
  answers.swarm_set_sticky = ({ scopeKey, patch, reset } = {}) => {
    if (reset) delete stickyStore[scopeKey];
    else stickyStore[scopeKey] = { ...(stickyStore[scopeKey] || {}), ...(patch || {}) };
    return structuredClone(stickyStore[scopeKey] || {});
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
import { LiveSwarmBoard } from '/src/components/orchestration/LiveSwarmBoard.tsx';
import { Composer } from '/src/components/chat/Composer.tsx';

export function MountHistoryBoard() {
  return (
    <TooltipProvider>
      <div className="bg-background text-foreground flex h-screen w-screen flex-col overflow-hidden">
        <LiveSwarmBoard swarmId="swarm-task-2" hideExpandToggle />
      </div>
    </TooltipProvider>
  );
}

const STICKY_TAB = {
  id: 'tab-proof-sticky',
  title: 'Claude',
  harness: 'claude',
  model: 'claude-sonnet-4-6',
  permissionMode: 'default',
  status: 'idle',
  created: '2026-12-16T09:00:00.000Z',
  modified: '2026-12-16T09:00:00.000Z',
};

export function MountStickyComposer() {
  const [draft, setDraft] = useState('');
  return (
    <TooltipProvider>
      <div className="bg-background text-foreground flex h-screen flex-col justify-end p-4">
        <Composer
          tab={STICKY_TAB}
          cwd="/repo/app"
          busy={false}
          draft={draft}
          onDraftChange={setDraft}
          onSend={async () => {}}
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
`;

const SCENES = {
  history: String.raw`
import { MountHistoryBoard } from '/proof-shared.tsx';
export function mount(root) { root.render(<MountHistoryBoard />); }
`,
  sticky: String.raw`
import { MountStickyComposer } from '/proof-shared.tsx';
export function mount(root) { root.render(<MountStickyComposer />); }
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
      slug: "run-history-switcher",
      entry: "history",
      readySelector: '[data-testid="swarm-board-view"]',
      viewport: { width: 580, height: 640 },
      arrangeFn: async (page) => {
        const bar = page.locator('[data-testid="swarm-run-history-bar"]');
        if (!CAPTURE_ONLY) {
          await bar.waitFor({ timeout: 10_000 });
        } else {
          await page.waitForTimeout(250);
        }
        if ((await bar.count()) > 0) {
          await page.locator('[data-testid="swarm-run-option-swarm-task-1"]').click();
          await page.locator('[data-testid="swarm-jump-to-latest"]').waitFor({ timeout: 10_000 });
        }
      },
      assertFn: async (page) => {
        const board = page.locator('[data-testid="swarm-board-view"]');
        check((await board.getAttribute("data-readonly")) === "true", "expected historical run to be read-only");
        check((await page.locator('[data-testid="swarm-jump-to-latest"]').count()) === 1, "expected Jump to latest pill");
        const txt = await board.textContent();
        check(txt?.includes("Fix sidebar badge spacing"), "expected Task 1 goal rendered when selected");
      },
    },
    {
      nn: "02",
      slug: "server-sticky-composer",
      entry: "sticky",
      readySelector: "[data-composer]",
      viewport: { width: 760, height: 600 },
      arrangeFn: async (page) => {
        const trigger = page.locator('[data-testid="swarm-config-trigger"]');
        if (!CAPTURE_ONLY) {
          await page.locator('[data-testid="swarm-config-trigger"][aria-pressed="true"]').waitFor({ timeout: 10_000 });
          await trigger.click();
          await page.locator('[data-testid="swarm-config-enabled-switch"]').waitFor({ timeout: 10_000 });
        } else {
          await page.waitForTimeout(300);
          if ((await trigger.count()) > 0) {
            await trigger.click();
            await page.locator('[data-testid="swarm-config-enabled-switch"]').waitFor({ timeout: 5_000 }).catch(() => {});
          }
        }
      },
      assertFn: async (page) => {
        const trigger = page.locator('[data-testid="swarm-config-trigger"]');
        check((await trigger.getAttribute("aria-pressed")) === "true", "expected Composer hydrated with server sticky enabled=true");
        const label = await trigger.textContent();
        check(label?.includes("4w") && label?.includes("branch"), `expected synced '4w · branch' summary, got '${label}'`);
      },
    },
  ];

  for (const c of cases) {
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
      await page.locator(c.readySelector).waitFor({ timeout: 20_000 });
      if (c.arrangeFn) await c.arrangeFn(page);
      if (!CAPTURE_ONLY) await c.assertFn(page);
      await page.screenshot({ path: join(shots, `${c.nn}-${c.slug}-${theme}.png`), animations: "disabled" });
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

if (failures.length > 0 && !CAPTURE_ONLY) process.exit(1);
