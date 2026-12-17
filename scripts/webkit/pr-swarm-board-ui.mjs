#!/usr/bin/env node
// Swarm board UI/UX & live sync proof: real-WebKit scenes in dark and light themes.
//
//   node scripts/webkit/pr-swarm-board-ui.mjs                      assertions on
//   PROOF_CAPTURE_ONLY=1 node scripts/webkit/pr-swarm-board-ui.mjs screenshots only (for BEFORE on main)
//   WEBKIT_LAYOUT_SCREENSHOTS=<dir>                                output directory
//   PROOF_SCENES=01,02                                             subset of scenes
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
const NOW = Date.parse("2026-12-11T10:00:00.000Z");
const shots =
  process.env.WEBKIT_LAYOUT_SCREENSHOTS ??
  (await mkdtemp(join(tmpdir(), "terminalx-swarm-board-")));
await mkdir(shots, { recursive: true });

const failures = [];
function check(ok, message) {
  if (ok) return true;
  if (CAPTURE_ONLY) return false;
  throw new assert.AssertionError({ message, actual: ok, expected: true, operator: "check" });
}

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
import React from 'react';
import { TooltipProvider } from '/src/components/ui/tooltip.tsx';
import { SwarmBoardView } from '/src/components/orchestration/SwarmBoardView.tsx';

export const NOW = ${NOW};
const ago = (mins) => new Date(NOW - mins * 60_000).toISOString();

export const SWARM_STATE = {
  swarmId: 'swarm-proof-1',
  title: 'Swarm UI Polish & Live Sync',
  goal: 'Keep the hive graph, members list and overview synced in real time.',
  createdAt: ago(95),
  updatedAt: ago(1),
  workers: [
    { id: 'coordinator', name: 'coordinator', role: 'Coordinator', model: 'claude-sonnet-4-6', state: 'working', ownedSlice: 'Coordinate threads', machineTarget: { kind: 'local', hostId: 'local' }, lastPostSeq: 4 },
    { id: 'ui-fixer', name: 'ui-fixer', role: 'Fix Swarm Hive & Header', model: 'claude-sonnet-4-6', state: 'working', ownedSlice: 'SwarmHiveGraph.tsx', workspaceMode: 'share', machineTarget: { kind: 'local', hostId: 'local' }, lastPostSeq: 3 },
    { id: 'qa-verifier', name: 'qa-verifier', role: 'Verify Dark & Light shots', model: 'claude-sonnet-4-6', state: 'blocked', ownedSlice: 'scripts/webkit', workspaceMode: 'branch', machineTarget: { kind: 'local', hostId: 'local' }, lastPostSeq: 2 },
    { id: 'rust-sync', name: 'rust-sync', role: 'Auto-move tasks on [done]', model: 'claude-sonnet-4-6', state: 'waiting', ownedSlice: 'swarm_board.rs', workspaceMode: 'inherit', machineTarget: { kind: 'local', hostId: 'local' }, lastPostSeq: 5 },
    { id: 'old-scout', name: 'old-scout', role: 'Initial file audit', model: 'claude-sonnet-4-6', state: 'killed', ownedSlice: 'Read-only audit', machineTarget: { kind: 'local', hostId: 'local' }, lastPostSeq: 1 },
  ],
  messages: [
    { seq: 1, sender: 'old-scout', text: '@coordinator [done] Verified all swarm files.', createdAt: ago(60) },
    { seq: 2, sender: 'qa-verifier', text: '@coordinator Waiting on hive layout update before capturing screenshots.', createdAt: ago(18) },
    { seq: 3, sender: 'ui-fixer', text: '@coordinator Updated honeycomb beam lines, handle labels and title wrapping.', createdAt: ago(6) },
    { seq: 4, sender: 'coordinator', text: '@ui-fixer Please verify narrow right-panel header fit as well.', createdAt: ago(3) },
    { seq: 5, sender: 'rust-sync', text: '@coordinator [done] Overview auto-moves tasks to review on done reports.', createdAt: ago(1) },
  ],
  threads: [],
  overview: {
    revision: 4,
    source: 'coordinator',
    updatedAt: ago(4),
    overview: {
      version: 1,
      goal: { title: 'Swarm UI Polish & Live Sync', line: 'Fix hive layout, narrow header fit, and live task transitions.' },
      tasks: [
        { id: 't1', title: 'Fix hive graph & narrow header', owners: ['ui-fixer'], state: 'active' },
        { id: 't2', title: 'Verify dark & light captures', owners: ['qa-verifier'], state: 'blocked' },
        { id: 't3', title: 'Auto-move tasks on done', owners: ['rust-sync'], state: 'needs_you' },
        { id: 't4', title: 'Audit swarm files', owners: ['coordinator'], state: 'done' },
        { id: 't5', title: 'Clean up board counts', owners: ['coordinator'], state: 'done' },
      ],
      threads: [
        { id: 'th-ui', title: 'Swarm Hive UI', tasks: ['t1', 't2'] },
        { id: 'th-sync', title: 'Live Board Sync', tasks: ['t3'] },
        { id: 'th-cleanup', title: 'Cleanup & Batch 1', tasks: ['t4', 't5'] },
      ],
    },
  },
};

export const DENSE_DONE_STATE = {
  swarmId: 'swarm-proof-dense',
  title: 'Cloud VM Desktop Parity Delivery',
  goal: 'Verify dense completed Swarm Hive renders crisp pinwheel status marks without viewport overflow.',
  createdAt: ago(120),
  updatedAt: ago(2),
  workers: [
    { id: 'coordinator', name: 'coordinator', role: 'Coordinator', model: 'claude-sonnet-4-6', state: 'waiting', ownedSlice: 'Coordinate threads', machineTarget: { kind: 'local', hostId: 'local' }, lastPostSeq: 3 },
    { id: 'fix-shell', name: 'fix-shell', role: 'Fix Shell', model: 'claude-sonnet-4-6', state: 'waiting', ownedSlice: 'shell', workspaceMode: 'share', machineTarget: { kind: 'local', hostId: 'local' }, lastPostSeq: 1 },
    { id: 'fix-desktop', name: 'fix-desktop', role: 'Fix Desktop', model: 'claude-sonnet-4-6', state: 'waiting', ownedSlice: 'desktop', workspaceMode: 'share', machineTarget: { kind: 'local', hostId: 'local' }, lastPostSeq: 1 },
    { id: 'fix-chat', name: 'fix-chat', role: 'Fix Chat', model: 'claude-sonnet-4-6', state: 'waiting', ownedSlice: 'chat', workspaceMode: 'share', machineTarget: { kind: 'local', hostId: 'local' }, lastPostSeq: 1 },
    { id: 'fix-panel', name: 'fix-panel', role: 'Fix Panel', model: 'claude-sonnet-4-6', state: 'waiting', ownedSlice: 'panel', workspaceMode: 'share', machineTarget: { kind: 'local', hostId: 'local' }, lastPostSeq: 1 },
    { id: 'fix-sidebar', name: 'fix-sidebar', role: 'Fix Sidebar', model: 'claude-sonnet-4-6', state: 'waiting', ownedSlice: 'sidebar', workspaceMode: 'share', machineTarget: { kind: 'local', hostId: 'local' }, lastPostSeq: 1 },
    { id: 'audit-shell', name: 'audit-shell', role: 'Audit Shell', model: 'claude-sonnet-4-6', state: 'waiting', ownedSlice: 'audit', workspaceMode: 'inherit', machineTarget: { kind: 'local', hostId: 'local' }, lastPostSeq: 2 },
    { id: 'audit-chat', name: 'audit-chat', role: 'Audit Chat', model: 'claude-sonnet-4-6', state: 'waiting', ownedSlice: 'audit', workspaceMode: 'inherit', machineTarget: { kind: 'local', hostId: 'local' }, lastPostSeq: 2 },
    { id: 'audit-desk', name: 'audit-desk', role: 'Audit Desk', model: 'claude-sonnet-4-6', state: 'waiting', ownedSlice: 'audit', workspaceMode: 'inherit', machineTarget: { kind: 'local', hostId: 'local' }, lastPostSeq: 2 },
    { id: 'audit-panel', name: 'audit-panel', role: 'Audit Panel', model: 'claude-sonnet-4-6', state: 'waiting', ownedSlice: 'audit', workspaceMode: 'inherit', machineTarget: { kind: 'local', hostId: 'local' }, lastPostSeq: 2 },
    { id: 'audit-side', name: 'audit-side', role: 'Audit Side', model: 'claude-sonnet-4-6', state: 'waiting', ownedSlice: 'audit', workspaceMode: 'inherit', machineTarget: { kind: 'local', hostId: 'local' }, lastPostSeq: 2 },
  ],
  messages: [
    { seq: 1, sender: 'fix-shell', text: '@coordinator [done] Parity shell fixes merged.', createdAt: ago(15) },
    { seq: 2, sender: 'audit-side', text: '@coordinator [done] All 5 audit checks passed.', createdAt: ago(8) },
    { seq: 3, sender: 'coordinator', text: '11 of 11 tasks completed cleanly.', createdAt: ago(2) },
  ],
  threads: [],
  overview: {
    revision: 6,
    source: 'coordinator',
    updatedAt: ago(2),
    overview: {
      version: 1,
      goal: { title: 'Cloud VM Desktop Parity Delivery', line: 'Complete parity delivery and post-fix verification.' },
      tasks: [
        { id: 'd1', title: 'Fix shell parity', owners: ['fix-shell'], state: 'done' },
        { id: 'd2', title: 'Fix desktop parity', owners: ['fix-desktop'], state: 'done' },
        { id: 'd3', title: 'Fix chat parity', owners: ['fix-chat'], state: 'done' },
        { id: 'd4', title: 'Fix panel parity', owners: ['fix-panel'], state: 'done' },
        { id: 'd5', title: 'Fix sidebar parity', owners: ['fix-sidebar'], state: 'done' },
        { id: 'd6', title: 'Audit shell', owners: ['audit-shell'], state: 'done' },
        { id: 'd7', title: 'Audit chat', owners: ['audit-chat'], state: 'done' },
        { id: 'd8', title: 'Audit desktop', owners: ['audit-desk'], state: 'done' },
        { id: 'd9', title: 'Audit panel', owners: ['audit-panel'], state: 'done' },
        { id: 'd10', title: 'Audit sidebar', owners: ['audit-side'], state: 'done' },
        { id: 'd11', title: 'Final signoff', owners: ['coordinator'], state: 'done' },
      ],
      threads: [
        { id: 'delivery', title: 'Cloud VM Desktop Parity Delivery', tasks: ['d1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7', 'd8', 'd9', 'd10', 'd11'] },
      ],
    },
  },
};

export const MountBoard = ({ initialTab, width, state = SWARM_STATE }) => (
  <TooltipProvider>
    <div className="bg-background text-foreground" style={{ width, height: '100vh', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      <SwarmBoardView state={state} initialTab={initialTab} isLive hideExpandToggle onAddWorker={() => {}} />
    </div>
  </TooltipProvider>
);
`;

const SCENES = {
  graph: String.raw`
import { MountBoard } from '/proof-shared.tsx';
export function mount(root) { root.render(<MountBoard initialTab="graph" width={540} />); }
`,
  denseDone: String.raw`
import { MountBoard, DENSE_DONE_STATE } from '/proof-shared.tsx';
export function mount(root) { root.render(<MountBoard initialTab="graph" width={540} state={DENSE_DONE_STATE} />); }
`,
  overview: String.raw`
import { MountBoard } from '/proof-shared.tsx';
export function mount(root) { root.render(<MountBoard initialTab="overview" width={540} />); }
`,
  members: String.raw`
import { MountBoard } from '/proof-shared.tsx';
export function mount(root) { root.render(<MountBoard initialTab="members" width={540} />); }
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
      slug: "swarm-graph-hive",
      entry: "graph",
      viewport: { width: 540, height: 680 },
      assertFn: async (page) => {
        const heading = await page.locator("header h2").textContent();
        check(heading?.includes("Swarm UI Polish"), `header should show goal title, got: ${heading}`);
        const beamCount = await page.locator('[data-testid="swarm-honeycomb-beam"]').count();
        check(beamCount === 1, `expected live message beam, got ${beamCount}`);
        const otherCount = await page.locator('[data-testid="swarm-honeycomb-group-other"]').count();
        check(otherCount === 1, `expected Other hex for retired worker, got ${otherCount}`);
      },
    },
    {
      nn: "02",
      slug: "swarm-overview-live",
      entry: "overview",
      viewport: { width: 540, height: 680 },
      assertFn: async (page) => {
        const updated = await page.locator('[data-testid="swarm-overview-updated"]').textContent();
        check(/updated \d+m ago/.test(updated ?? ""), `expected updated age, got: ${updated}`);
        const staleNeedsYou = await page.locator('[data-testid="swarm-overview-needs-you"]').count();
        check(staleNeedsYou === 0, `expected stale needs_you cleared by newer [done], got ${staleNeedsYou}`);
      },
    },
    {
      nn: "03",
      slug: "swarm-members",
      entry: "members",
      viewport: { width: 540, height: 740 },
      arrangeFn: async (page) => {
        // Expanding rust-sync reveals the 'inherit' badge while ui-fixer ('share') and qa-verifier ('branch') show inline metadata labels.
        await page.locator('[data-testid="swarm-member-row-rust-sync"] [role="button"]').click();
      },
      assertFn: async (page) => {
        const uiFixerText = await page.locator('[data-testid="swarm-member-row-ui-fixer"]').textContent();
        check(uiFixerText?.includes("same checkout"), `expected 'same checkout' on ui-fixer, got: ${uiFixerText}`);
        const qaVerifierText = await page.locator('[data-testid="swarm-member-row-qa-verifier"]').textContent();
        check(qaVerifierText?.includes("own branch worktree"), `expected 'own branch worktree' on qa-verifier, got: ${qaVerifierText}`);
        const inheritBadge = await page.locator('[data-testid="swarm-worker-workspace-rust-sync"]').textContent();
        check(inheritBadge?.trim() === "coordinator's checkout", `expected "coordinator's checkout" workspace badge, got: ${inheritBadge}`);
      },
    },
    {
      nn: "04",
      slug: "swarm-add-worker",
      entry: "members",
      viewport: { width: 540, height: 680 },
      arrangeFn: async (page) => {
        await page.locator('[data-testid="swarm-add-worker-toggle"]').click();
        await page.locator('[data-testid="swarm-add-worker-workspace"]').selectOption("share");
      },
      assertFn: async (page) => {
        const select = page.locator('[data-testid="swarm-add-worker-workspace"]');
        const options = await select.locator("option").allTextContents();
        check(
          options.join("|") === "coordinator's checkout|same checkout|own branch worktree",
          `expected updated workspace options, got: ${options.join("|")}`,
        );
      },
    },
    {
      nn: "05",
      slug: "swarm-hive-dense-done",
      entry: "denseDone",
      viewport: { width: 540, height: 680 },
      assertFn: async (page) => {
        const rects = await page.locator("svg svg.status-pinwheel").evaluateAll((nodes) =>
          nodes.map((node) => {
            const r = node.getBoundingClientRect();
            return { w: r.width, h: r.height, state: node.getAttribute("data-status-pinwheel") };
          }),
        );
        check(rects.length >= 1, `expected nested done pinwheel SVG inside Hive, got ${rects.length}`);
        for (const r of rects) {
          check(
            r.w > 0 && r.w <= 24 && r.h > 0 && r.h <= 24,
            `expected bounded nested pinwheel <=24px, got ${JSON.stringify(r)}`,
          );
        }
        const zoomIn = page.getByRole("button", { name: /zoom in/i });
        if ((await zoomIn.count()) > 0) {
          await zoomIn.click();
          const zoomedRects = await page.locator("svg svg.status-pinwheel").evaluateAll((nodes) =>
            nodes.map((node) => {
              const r = node.getBoundingClientRect();
              return { w: r.width, h: r.height };
            }),
          );
          for (const r of zoomedRects) {
            check(r.w <= 32 && r.h <= 32, `expected zoomed nested pinwheel <=32px, got ${JSON.stringify(r)}`);
          }
          const resetBtn = page.getByRole("button", { name: /reset zoom/i });
          if ((await resetBtn.count()) > 0) await resetBtn.click();
        }
      },
    },
  ];

  for (const c of cases) {
    if (ONLY && !ONLY.has(c.nn)) continue;
    for (const theme of THEMES) {
      const ctx = await browser.newContext({ viewport: c.viewport, colorScheme: theme });
      const page = await ctx.newPage();
      await page.addInitScript(
        `(() => { const fixed = ${NOW}; const Orig = Date; class FixedDate extends Orig { constructor(...a){ super(...(a.length ? a : [fixed])); } static now(){ return fixed; } } window.Date = FixedDate; })()`,
      );
      await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => window.__proofReady === true, { timeout: 20_000 });
      await page.evaluate((t) => {
        document.documentElement.classList.toggle("dark", t === "dark");
        document.documentElement.dataset.theme = t;
      }, theme);
      await page.evaluate((entry) => window.mountScene(entry), c.entry);
      await page.locator('[data-testid="swarm-board-view"]').waitFor({ timeout: 20_000 });
      await page.evaluate(() => document.fonts.ready).catch(() => {});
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
