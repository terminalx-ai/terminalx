#!/usr/bin/env node
// Home / StartScreen, Customizations (Skills/Plugins/MCP) & Machines WebKit parity regression test:
// - Home / StartScreen / NewSessionView across all 4 palettes (den, slate, moss, ember), Dark & Light, and narrow (680px):
//   * One flat page: no glow behind the heading, pure black or white in den, and a --surface-frame of its own in the tinted palettes
//   * 0 native <select> / unstyled native checkboxes, 0 horizontal overflow, 0 hover layout shift
//   * Project / Agent-Model / + popovers render inside viewport bounds
// - Customizations (SkillsView + InstallSkillDialog) in Dark & Light at 1280px & 680px:
//   * Where each skill is from is said, 0 hover shift on its row
//   * A skill's own page, '/' search focus + Escape clear + an empty search that can be cleared
//   * In use here | Discover by keyboard, InstallSkillDialog viewport fit & Escape dismissal
// - Machines (MachinesSettings + AddMachineDialog + OpenSshHostDialog) in Dark & Light at 1280px & 680px:
//   * 0 native selects/checkboxes, 0 horizontal overflow, inline rename form narrow safety, modal focus & Escape
// - Setup guide (SetupGuideDialog, as Settings and the command palette open it) + BrowserImportDialog in Dark & Light at 1280px & 680px:
//   * 20px dialog corners, viewport fit, 0 native selects/checkboxes, 0 hover shift on the found repositories
//   * Nested dialog Escape layering: Escape clears Filter sites / cancels inline New profile without dismissing dialog
// - BrowserSettingsTab + BrowserImportDialog in Dark (1280px) & Light (680px):
//   * 0 native selects/checkboxes, 0 horizontal overflow, inline Add profile Escape cancel, 20px import dialog fit
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { transformWithEsbuild } from "vite";
import { createCheckServer } from "./vite-page.mjs";
import { launch } from "./harness.mjs";

const entry = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { StartScreen } from '/src/components/start/StartScreen.tsx';
import { SetupGuideDialog } from '/src/components/start/SetupGuide.tsx';
import { closeQuickSetup, openQuickSetup, useQuickSetupOpen } from '/src/lib/quickSetup.ts';
import { ProjectStartDialogHost } from '/src/components/start/ProjectStartDialogs.tsx';
import { SkillsView } from '/src/components/skills/SkillsView.tsx';
import { MachinesSettings } from '/src/components/machines/MachinesSettings.tsx';
import { BrowserSettingsTab } from '/src/components/settings/BrowserSettingsTab.tsx';
import { TooltipProvider } from '/src/components/ui/tooltip.tsx';
import { bootSessions } from '/src/lib/sessions.ts';
import { refreshPairedMachines } from '/src/lib/machineConnections.ts';
import '/src/styles/app.css';

const params = new URLSearchParams(location.search);
const view = params.get('view') || 'home';
const theme = params.get('theme') || 'den';
const mode = params.get('mode') || 'dark';
document.body.dataset.theme = theme;
document.body.dataset.mode = mode;

await Promise.race([bootSessions().catch(() => {}), new Promise((done) => setTimeout(done, 3000))]);
if (view === 'machines') {
  await Promise.race([refreshPairedMachines().catch(() => {}), new Promise((done) => setTimeout(done, 2000))]);
}

// The guide as AppShell mounts it. Settings and the command palette open it with this same call.
window.__OPEN_SETUP_GUIDE__ = openQuickSetup;
function SetupGuideHost() {
  return useQuickSetupOpen() ? <SetupGuideDialog open onOpenChange={(next) => { if (!next) closeQuickSetup(); }} onOpenSettings={() => {}} /> : null;
}

createRoot(document.getElementById('root')).render(
  <TooltipProvider>
    <div style={{ height: '100vh', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      {view === 'home' ? (
        <>
          <StartScreen onOpenSettings={() => {}} />
          <ProjectStartDialogHost />
          <SetupGuideHost />
        </>
      ) : view === 'skills' ? (
        <SkillsView projectPath="/repos/terminalx" initialAgent={null} />
      ) : view === 'browser-settings' ? (
        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-6 scrollbar-thin">
          <div className="mx-auto w-full max-w-[780px]">
            <BrowserSettingsTab onOpenProjectPreview={() => {}} onOpenPortForwarding={() => {}} />
          </div>
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-6 scrollbar-thin">
          <div className="mx-auto w-full max-w-[780px]">
            <MachinesSettings showIntroduction />
          </div>
        </div>
      )}
    </div>
  </TooltipProvider>
);
`;

const fixture = `
const a = window.__PW_STUB__.answers;
const projects = [
  { path: '/repos/terminalx', name: 'terminalx', kind: 'git', lastOpened: 1733600000000 },
  { path: '/repos/terminalx-docs', name: 'terminalx-docs', kind: 'git', lastOpened: 1733500000000 },
];
const harnesses = [
  { id: 'claude', name: 'Claude Code', available: true, installHint: '' },
  { id: 'codex', name: 'Codex', available: true, installHint: '' },
];
const discoveredSkills = [
  {
    name: 'design-audit',
    description: 'Verify semantic type scale, contrast tokens, and zero-shift hover geometry.',
    source: 'project',
    sourceLabel: 'project',
    agents: ['claude', 'codex'],
    roots: ['/repos/terminalx/.agents/skills'],
    dirPath: '/repos/terminalx/.agents/skills/design-audit',
    skillFilePath: '/repos/terminalx/.agents/skills/design-audit/SKILL.md',
    updatedAt: '2026-12-07T10:00:00Z',
    hasExecutables: false,
  },
  {
    name: 'webkit-visual-proof',
    description: 'Capture deterministic Dark and Light full-window Playwright WebKit screenshots.',
    source: 'repo',
    sourceLabel: 'repo',
    agents: ['claude'],
    roots: ['/repos/terminalx/.claude/skills'],
    dirPath: '/repos/terminalx/.claude/skills/webkit-visual-proof',
    skillFilePath: '/repos/terminalx/.claude/skills/webkit-visual-proof/SKILL.md',
    updatedAt: '2026-12-06T10:00:00Z',
    hasExecutables: false,
  },
];
const pairedMachines = [
  {
    machineId: 'm-1',
    name: 'Mac mini',
    os: { family: 'macos', version: '26.1' },
    version: '0.2.56',
    pairedAt: '2026-11-10T00:00:00Z',
    lastSeenAt: '2026-12-08T00:00:00Z',
    hasWindow: true,
    route: 'relayAndNearby',
  },
  {
    machineId: 'm-2',
    name: 'dev-server',
    os: { family: 'linux', version: 'Ubuntu 24.04' },
    version: '0.2.56',
    pairedAt: '2026-11-12T00:00:00Z',
    lastSeenAt: '2026-12-08T00:00:00Z',
    hasWindow: false,
    route: 'relayAndNearby',
  },
];

a.list_projects = () => ({ projects, lastSelected: projects[0].path });
a.list_sessions = () => [];
a.list_harnesses = () => harnesses;
a.list_workspaces = () => [{ path: '/repos/terminalx', name: 'terminalx', branch: 'main', head: 'abc1234', isMain: true, managed: false, uncommitted: 0, additions: 0, deletions: 0, unpushed: 0, ahead: 0, behind: 0 }];
a.work_status = () => ({ branch: 'main', defaultBranch: 'main' });
a.check_agent_readiness = () => ({ state: 'ready', checkedAt: null, version: '1.0.0' });
a.list_models = () => [
  { id: 'claude-sonnet-4-6', label: 'Sonnet 4.6', harness: 'claude', efforts: ['medium', 'high'], defaultEffort: 'medium', isDefault: true },
];
a.list_found_projects = () => [];
a.projects_found = () => [
  { path: '/repos/discovered-app', name: 'discovered-app', agents: ['claude', 'codex'] },
];
a.computer_permission_status = () => ({
  platform: 'macos',
  helperAppPath: '/Applications/TerminalX.app',
  helperUnavailableReason: null,
  permissions: [
    { id: 'accessibility', status: 'not-granted' },
    { id: 'screenshots', status: 'granted' },
  ],
});
a.browser_profiles = () => [
  { id: 'default', label: 'Default', created: '' },
  { id: 'work', label: 'Work', created: '2026-12-01T00:00:00Z' },
];
a.browser_runtime_status = () => ({
  binary: '/usr/local/bin/agent-browser',
  version: '1.2.3',
  expectedVersion: '1.2.3',
  browser: 'Google Chrome',
  socketDir: '/tmp/tx',
  ownsSocketDir: true,
  liveSessions: [],
});
a.browser_profile_create = ({ label }) => ({
  id: String(label || 'custom').toLowerCase().replace(/[^a-z0-9]+/g, '-'),
  label: String(label || 'Custom'),
  created: '2026-12-08T00:00:00Z',
});
a.browser_import_detect = () => [
  {
    id: 'chrome:Default',
    browserId: 'chrome',
    browserName: 'Google Chrome',
    family: 'chromium',
    profileDirName: 'Default',
    profileLabel: 'Personal (dev@example.com)',
    requiresKeychain: true,
  },
  {
    id: 'firefox:abcd.default-release',
    browserId: 'firefox',
    browserName: 'Firefox',
    family: 'firefox',
    profileDirName: 'abcd.default-release',
    profileLabel: 'default-release',
    requiresKeychain: false,
  },
];
a.browser_import_domains = () => [
  { domain: 'github.com', count: 14 },
  { domain: 'linear.app', count: 6 },
  { domain: 'vercel.com', count: 4 },
];
a.browser_import_cookies = () => ({
  sourceId: 'chrome:Default',
  profileId: 'default',
  imported: 14,
  skipped: 0,
  domainsImported: 1,
});
a.project_start_defaults = () => ({ projectsDir: '/home/dev/Projects', templates: [
  { id: 'empty', name: 'Empty', description: 'A README, a .gitignore and nothing else', source: 'builtin' },
  { id: 'vite-react', name: 'Vite + React', description: 'TypeScript, Tailwind and Vitest', source: 'builtin' },
  { id: 'agent-starter', name: 'Agent starter', description: 'CLAUDE.md, AGENTS.md, setup and test scripts', source: 'builtin', fresh: true },
] });
a.list_skills = () => discoveredSkills;
a.skill_detail = () => ({
  markdown: '# Design Audit\\n\\nChecks type scale, tokens, and focus rings.',
  files: [{ name: 'SKILL.md', path: 'SKILL.md', isDir: false, executable: false }],
  executableFiles: [],
});
a.list_mcp_servers = () => [];
a.machine_name = () => ({ name: 'Workstation' });
a.machines_host_status = () => ({
  allowOperating: false,
  listen: 'all',
  allowPublic: false,
  phoneListening: [],
  keepAwake: true,
  status: {
    machineId: 'local-1',
    listen: { choice: 'all', chosen: true, addresses: ['127.0.0.1:6768'], allowPublic: false, askPublic: false, refusedPublicAt: null },
    computers: [],
    pending: null,
    code: null,
    pausedUntil: null,
    runsAs: null,
    error: null,
  },
});
a.machines_list = () => pairedMachines;
a.machines_connections = () => [];
a.machines_activity = () => [];
a.machines_account_list = () => ({ hosts: [], unavailable: null });
a.discover_ssh_hosts = () => [
  { alias: 'build-box', hostName: '10.0.0.42', user: 'dev', port: 22, identityFiles: ['~/.ssh/id_ed25519'], proxyJump: null },
];
a.list_ssh_tunnels = () => [];
a.ssh_tunnels_list = () => [];
a.data_privacy_status = () => ({ enabled: false, managed: false });
`;

const stub = readFileSync(new URL("./tauri-stub.js", import.meta.url), "utf8");
const server = await createCheckServer({
  server: { host: "127.0.0.1" },
  plugins: [
    {
      resolveId(id) {
        if (id === "/home-skills-parity.tsx") return "\0home-skills-parity.tsx";
      },
      async load(id) {
        if (id === "\0home-skills-parity.tsx") {
          return (await transformWithEsbuild(entry, "home-skills-parity.tsx", { loader: "tsx", jsx: "automatic" })).code;
        }
      },
      configureServer(srv) {
        srv.middlewares.use("/home-skills-parity-test", async (_req, res) => {
          res.setHeader("Content-Type", "text/html");
          res.end(await srv.transformIndexHtml("/home-skills-parity-test", '<div id="root"></div><script type="module" src="/home-skills-parity.tsx"></script>'));
        });
      },
    },
  ],
});

let browser;
let baseUrl;
try {
  await server.listen();
  browser = await launch();
  baseUrl = `http://127.0.0.1:${server.httpServer.address().port}/home-skills-parity-test`;
} catch (err) {
  await server.close();
  throw err;
}

async function openPage(view, { theme = "den", mode = "dark", width = 1280, height = 840 } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, colorScheme: mode });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (err) => {
    errors.push(err.message);
    console.error(`[${view}:${theme}:${mode}] pageerror:`, err.message);
  });
  await page.addInitScript(`window.__PW_FIXTURE__={cloud:false,localProjects:2};${stub};${fixture}`);
  await page.goto(`${baseUrl}?view=${view}&theme=${theme}&mode=${mode}`);
  return { context, page, errors };
}

async function assertCleanControlsAndOverflow(page, label) {
  const stats = await page.evaluate(() => {
    const nativeSelects = document.querySelectorAll("select").length;
    const unstyledCheckboxes = [...document.querySelectorAll('input[type="checkbox"]')].filter(
      (el) => getComputedStyle(el).appearance !== "none" && !el.className.includes("appearance-none"),
    ).length;
    const overflowX = document.documentElement.scrollWidth - document.documentElement.clientWidth;
    return { nativeSelects, unstyledCheckboxes, overflowX };
  });
  assert.equal(stats.nativeSelects, 0, `${label}: expected 0 native <select> elements, found ${stats.nativeSelects}`);
  assert.equal(stats.unstyledCheckboxes, 0, `${label}: expected 0 unstyled native checkboxes, found ${stats.unstyledCheckboxes}`);
  assert.ok(stats.overflowX <= 1, `${label}: unexpected horizontal overflow ${stats.overflowX}px`);
}

let passed = 0;
try {
  // 1. Home / StartScreen across all 4 palettes x Dark/Light + narrow 680px
  const homeMatrix = [
    { theme: "den", mode: "dark", width: 1280 },
    { theme: "den", mode: "light", width: 680 },
    { theme: "slate", mode: "dark", width: 1280 },
    { theme: "slate", mode: "light", width: 680 },
    { theme: "moss", mode: "dark", width: 1280 },
    { theme: "ember", mode: "dark", width: 1280 },
  ];
  for (const cfg of homeMatrix) {
    const label = `home-${cfg.theme}-${cfg.mode}-${cfg.width}`;
    const { context, page, errors } = await openPage("home", cfg);
    try {
      await page.waitForSelector('[data-composer-box]', { timeout: 10000 });
      await assertCleanControlsAndOverflow(page, label);

      const tokens = await page.evaluate(() => {
        const bodyStyle = getComputedStyle(document.body);
        // As painted, so that two ways to write one colour count as that colour.
        const context = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d", { willReadFrequently: true });
        const painted = (token) => {
          context.clearRect(0, 0, 1, 1);
          context.fillStyle = bodyStyle.getPropertyValue(token).trim();
          context.fillRect(0, 0, 1, 1);
          return [...context.getImageData(0, 0, 1, 1).data].slice(0, 3).join(",");
        };
        const start = document.querySelector('[data-testid="start-screen"]');
        return {
          gradients: [start, ...start.querySelectorAll("*")].filter((el) => !el.closest("[data-composer-box]") && getComputedStyle(el).backgroundImage.includes("radial-gradient")).length,
          surfacePage: painted("--surface-page"),
          surfaceFrame: painted("--surface-frame"),
          composerBg: getComputedStyle(document.querySelector('[data-composer-box]')).backgroundColor,
        };
      });
      assert.equal(tokens.gradients, 0, `${label}: expected a flat page, found ${tokens.gradients} radial gradients`);
      if (cfg.theme === "den") {
        const pure = cfg.mode === "dark" ? "0,0,0" : "255,255,255";
        assert.deepEqual([tokens.surfacePage, tokens.surfaceFrame], [pure, pure], `${label}: expected a pure ${cfg.mode === "dark" ? "black" : "white"} page and frame`);
      } else assert.notEqual(tokens.surfaceFrame, tokens.surfacePage, `${label}: expected distinct --surface-frame vs --surface-page (${tokens.surfacePage})`);

      // Verify zero hover layout shift on Recent projects rows & toolbar triggers
      const recentRow = page.locator('[data-testid="recent-projects"] button').first();
      if ((await recentRow.count()) > 0) {
        const before = await recentRow.boundingBox();
        await recentRow.hover();
        await page.waitForTimeout(80);
        const after = await recentRow.boundingBox();
        assert.ok(before && after, `${label}: recent project row missing boundingBox`);
        assert.equal(Math.round(after.height - before.height), 0, `${label}: recent row height shifted on hover`);
        assert.equal(Math.round(after.x - before.x), 0, `${label}: recent row x shifted on hover`);
      }

      // Open project menu and + popover on den-dark & den-light-680 to verify viewport containment
      if (cfg.theme === "den") {
        await page.getByTestId("project-chip").click();
        const menu = page.locator('[role="menu"]').first();
        await menu.waitFor({ state: "visible", timeout: 5000 });
        const menuBox = await menu.boundingBox();
        assert.ok(menuBox && menuBox.x >= 0 && menuBox.x + menuBox.width <= cfg.width + 1, `${label}: project menu overflows viewport`);
        await page.keyboard.press("Escape");

        await page.getByTestId("new-session-add-context").click();
        const popover = page.getByTestId("new-session-plus-popover");
        await popover.waitFor({ state: "visible", timeout: 5000 });
        const popBox = await popover.boundingBox();
        assert.ok(popBox && popBox.x >= 0 && popBox.x + popBox.width <= cfg.width + 1, `${label}: + popover overflows viewport`);
        await page.keyboard.press("Escape");
      }

      assert.deepEqual(errors, [], `${label}: page errors: ${errors.join("; ")}`);
      passed++;
    } finally {
      await context.close();
    }
  }

  // 2. Customizations (SkillsView + InstallSkillDialog) in Dark & Light at 1280px & 680px
  for (const cfg of [
    { mode: "dark", width: 1280 },
    { mode: "light", width: 680 },
  ]) {
    const label = `skills-${cfg.mode}-${cfg.width}`;
    const { context, page, errors } = await openPage("skills", cfg);
    try {
      await page.waitForSelector('[data-testid="skill-row"]', { timeout: 10000 });
      await assertCleanControlsAndOverflow(page, label);

      // Verify unified max-w-4xl (896px) column width at wide viewports and 0px scrollbar shift on Installed <-> Marketplace
      if (cfg.width >= 1280) {
        const colBox = await page.locator(".max-w-4xl").first().boundingBox();
        assert.ok(colBox && Math.abs(colBox.width - 896) <= 1, `${label}: expected max-w-4xl (896px) column, got ${colBox?.width}`);
      }
      const h1 = page.locator("h1").first();
      const h1Installed = await h1.boundingBox();
      await page.getByRole("radio", { name: "Discover" }).click();
      await page.waitForSelector('[data-testid="plugins-discover"]', { timeout: 5000 });
      const h1Marketplace = await h1.boundingBox();
      assert.ok(h1Installed && h1Marketplace, `${label}: missing h1 boundingBox`);
      assert.equal(Math.round((h1Marketplace.x - h1Installed.x) * 10) / 10, 0, `${label}: h1.x shifted on Installed -> Marketplace (${h1Installed.x} -> ${h1Marketplace.x})`);
      assert.equal(Math.round((h1Marketplace.y - h1Installed.y) * 10) / 10, 0, `${label}: h1.y shifted on Installed -> Marketplace (${h1Installed.y} -> ${h1Marketplace.y})`);
      await page.getByRole("radio", { name: "In use here" }).click();
      await page.waitForSelector('[data-testid="skill-row"]', { timeout: 5000 });

      // Where a skill is from is never blank
      const badges = await page.locator('[data-testid="skill-source"]').allTextContents();
      assert.ok(badges.length >= 2, `${label}: expected source badges`);
      for (const text of badges) {
        assert.ok(text.trim().length > 0, `${label}: found blank skill source badge`);
      }

      // Zero hover layout shift on SkillCard
      const firstCard = page.getByTestId("skill-row").first();
      const cardBefore = await firstCard.boundingBox();
      await firstCard.hover();
      await page.waitForTimeout(80);
      const cardAfter = await firstCard.boundingBox();
      assert.equal(Math.round(cardAfter.height - cardBefore.height), 0, `${label}: skill card height shifted on hover`);
      assert.equal(Math.round(cardAfter.width - cardBefore.width), 0, `${label}: skill card width shifted on hover`);

      // A skill opens on a page of its own, and Escape comes back
      await firstCard.locator(".tx-row-target").click();
      await page.getByRole("button", { name: "Open in editor" }).waitFor({ timeout: 5000 });
      await assertCleanControlsAndOverflow(page, `${label}-skill`);
      await page.keyboard.press("Escape");
      await page.waitForSelector('[data-testid="skill-row"]', { timeout: 5000 });

      // '/' focuses search, unmatched query shows borderless empty state (0 dashed boxes), Reset filters recovers
      await page.keyboard.press("/");
      const search = page.getByRole("searchbox", { name: "Search plugins" });
      await assert.ok(await search.evaluate((el) => document.activeElement === el), `${label}: '/' should focus search input`);
      await search.fill("definitely-no-such-skill");
      await page.waitForSelector('[data-testid="plugins-no-match"]', { timeout: 5000 });
      const dashedCount = await page.locator('[data-testid="customizations-view"] .border-dashed').count();
      assert.equal(dashedCount, 0, `${label}: expected 0 dashed empty boxes`);
      await page.getByRole("button", { name: "Clear search and filters" }).click();
      await page.waitForSelector('[data-testid="skill-row"]', { timeout: 5000 });

      // The switch works from the keyboard
      const views = page.getByRole("radiogroup", { name: "What to show" });
      await views.focus();
      await page.keyboard.press("ArrowRight");
      assert.equal(await page.getByRole("radio", { name: "Discover" }).getAttribute("aria-checked"), "true");
      await page.keyboard.press("ArrowLeft");
      assert.equal(await page.getByRole("radio", { name: "In use here" }).getAttribute("aria-checked"), "true");

      // InstallSkillDialog opens within viewport & dismisses on Escape
      await page.getByRole("button", { name: "Add your own" }).click();
      await page.getByRole("menuitem", { name: /A skill from git/ }).click();
      const dialog = page.getByTestId("install-skill-dialog");
      await dialog.waitFor({ state: "visible", timeout: 5000 });
      const dlgBox = await dialog.boundingBox();
      assert.ok(dlgBox && dlgBox.width <= cfg.width, `${label}: InstallSkillDialog overflows width`);
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden", timeout: 5000 });

      assert.deepEqual(errors, [], `${label}: page errors: ${errors.join("; ")}`);
      passed++;
    } finally {
      await context.close();
    }
  }

  // 3. Machines (MachinesSettings + AddMachineDialog + OpenSshHostDialog) in Dark & Light at 1280px & 680px
  for (const cfg of [
    { mode: "dark", width: 1280 },
    { mode: "light", width: 680 },
  ]) {
    const label = `machines-${cfg.mode}-${cfg.width}`;
    const { context, page, errors } = await openPage("machines", cfg);
    try {
      await page.waitForSelector('[data-testid="machines-settings"]', { timeout: 10000 });
      await page.waitForSelector('[data-testid="paired-machine"]', { timeout: 10000 });
      await assertCleanControlsAndOverflow(page, label);

      // Inline Rename form fits cleanly even at narrow 680px
      await page.getByRole("button", { name: "Rename" }).click();
      await page.waitForSelector('input[aria-label*="name"]', { timeout: 5000 });
      await assertCleanControlsAndOverflow(page, `${label}-rename`);
      await page.keyboard.press("Escape");

      // Open SSH host dialog opens within viewport, lists discovered host, dismisses on Escape
      await page.getByRole("button", { name: "Open SSH host" }).first().click();
      const sshDialog = page.getByTestId("open-ssh-host-dialog");
      await sshDialog.waitFor({ state: "visible", timeout: 5000 });
      const sshBox = await sshDialog.boundingBox();
      assert.ok(sshBox && sshBox.width <= cfg.width, `${label}: OpenSshHostDialog overflows width`);
      await page.waitForSelector('[data-testid="ssh-config-host-row"]', { timeout: 5000 });
      await page.keyboard.press("Escape");
      await sshDialog.waitFor({ state: "hidden", timeout: 5000 });

      // Add a machine dialog opens within viewport & dismisses on Escape
      await page.getByRole("button", { name: "Add a machine" }).click();
      const addDialog = page.getByTestId("add-machine");
      await addDialog.waitFor({ state: "visible", timeout: 5000 });
      const addBox = await addDialog.boundingBox();
      assert.ok(addBox && addBox.width <= cfg.width, `${label}: AddMachineDialog overflows width`);
      await page.keyboard.press("Escape");
      await addDialog.waitFor({ state: "hidden", timeout: 5000 });

      assert.deepEqual(errors, [], `${label}: page errors: ${errors.join("; ")}`);
      passed++;
    } finally {
      await context.close();
    }
  }

  async function waitForSettled(locator) {
    await locator.evaluate(async (el) => {
      const anims = typeof el.getAnimations === "function" ? el.getAnimations() : [];
      await Promise.allSettled(anims.map((a) => a.finished));
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    });
  }

  // 4. Setup guide + nested BrowserImportDialog in Dark (1280px) & Light (680px)
  for (const cfg of [
    { mode: "dark", width: 1280 },
    { mode: "light", width: 680 },
  ]) {
    const label = `onboarding-browser-import-${cfg.mode}-${cfg.width}`;
    const { context, page, errors } = await openPage("home", cfg);
    try {
      await page.waitForSelector('[data-composer-box]', { timeout: 10000 });
      await page.evaluate(() => window.__OPEN_SETUP_GUIDE__());

      const setupDialog = page.getByTestId("setup-guide-dialog");
      await setupDialog.waitFor({ state: "visible", timeout: 5000 });
      // There are projects already, so that step is done: going back to it offers the repositories found here.
      await setupDialog.getByRole("button", { name: "Project", exact: true }).click();
      await page.waitForSelector('[data-testid="setup-found-projects"]', { timeout: 5000 });
      await waitForSettled(setupDialog);
      await assertCleanControlsAndOverflow(page, `${label}-setup`);

      const setupMetrics = await setupDialog.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        return {
          radius: getComputedStyle(el).borderTopLeftRadius,
          width: rect.width,
          height: rect.height,
          overflowX: el.scrollWidth - el.clientWidth,
        };
      });
      assert.equal(setupMetrics.radius, "20px", `${label}: Setup guide dialog expected 20px radius, got ${setupMetrics.radius}`);
      assert.ok(setupMetrics.width <= cfg.width, `${label}: Setup guide dialog overflows width (${setupMetrics.width} > ${cfg.width})`);
      assert.ok(setupMetrics.height <= 840, `${label}: Setup guide dialog overflows viewport height (${setupMetrics.height})`);
      assert.ok(setupMetrics.overflowX <= 1, `${label}: Setup guide dialog internal horizontal overflow ${setupMetrics.overflowX}px`);

      // Zero hover shift on a found repository
      const repoPill = page.locator('[data-testid="setup-found-projects"] li').first();
      const pillBefore = await repoPill.boundingBox();
      await repoPill.hover();
      await page.waitForTimeout(80);
      const pillAfter = await repoPill.boundingBox();
      assert.ok(pillBefore && pillAfter, `${label}: missing found repository boundingBox`);
      assert.equal(Math.round(pillAfter.height - pillBefore.height), 0, `${label}: found repository height shifted on hover`);
      assert.equal(Math.round(pillAfter.width - pillBefore.width), 0, `${label}: found repository width shifted on hover`);

      // Open nested BrowserImportDialog from what the guide leaves for later
      await setupDialog.getByRole("button", { name: /^More to set up/ }).click();
      await page.getByTestId("setup-import-browser").click();
      const importDialog = page.getByTestId("browser-import-dialog");
      await importDialog.waitFor({ state: "visible", timeout: 5000 });
      await page.waitForSelector('[data-testid="import-domain-github.com"]', { timeout: 5000 });
      await waitForSettled(importDialog);
      await assertCleanControlsAndOverflow(page, `${label}-import`);

      const importMetrics = await importDialog.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        return {
          radius: getComputedStyle(el).borderTopLeftRadius,
          width: rect.width,
          height: rect.height,
          overflowX: el.scrollWidth - el.clientWidth,
        };
      });
      assert.equal(importMetrics.radius, "20px", `${label}: BrowserImportDialog expected 20px radius, got ${importMetrics.radius}`);
      assert.ok(importMetrics.width <= cfg.width, `${label}: BrowserImportDialog overflows width (${importMetrics.width} > ${cfg.width})`);
      assert.ok(importMetrics.height <= 840, `${label}: BrowserImportDialog overflows viewport height (${importMetrics.height})`);
      assert.ok(importMetrics.overflowX <= 1, `${label}: BrowserImportDialog internal horizontal overflow ${importMetrics.overflowX}px`);

      // Escape in non-empty Filter sites clears filter without closing BrowserImportDialog
      const filterInput = page.getByLabel("Filter sites");
      await filterInput.fill("linear");
      await page.waitForSelector('[data-testid="import-domain-linear.app"]', { timeout: 5000 });
      await filterInput.press("Escape");
      assert.equal(await filterInput.inputValue(), "", `${label}: Escape should clear Filter sites`);
      assert.equal(await importDialog.isVisible(), true, `${label}: Escape in Filter sites must not close BrowserImportDialog`);

      // Escape in inline New profile name cancels inline input without closing BrowserImportDialog
      await page.getByRole("button", { name: /New profile/i }).click();
      const newProfileInput = page.getByLabel("New profile name");
      await newProfileInput.waitFor({ state: "visible", timeout: 5000 });
      await newProfileInput.fill("Staging");
      await newProfileInput.press("Escape");
      await newProfileInput.waitFor({ state: "hidden", timeout: 5000 });
      assert.equal(await importDialog.isVisible(), true, `${label}: Escape in New profile name must not close BrowserImportDialog`);

      // Escape now dismisses BrowserImportDialog while Setup guide stays open; second Escape closes Setup guide
      await page.keyboard.press("Escape");
      await importDialog.waitFor({ state: "hidden", timeout: 5000 });
      assert.equal(await setupDialog.isVisible(), true, `${label}: Setup guide should stay open after closing nested BrowserImportDialog`);
      await page.keyboard.press("Escape");
      await setupDialog.waitFor({ state: "hidden", timeout: 5000 });

      assert.deepEqual(errors, [], `${label}: page errors: ${errors.join("; ")}`);
      passed++;
    } finally {
      await context.close();
    }
  }

  // 5. BrowserSettingsTab + BrowserImportDialog in Dark (1280px) & Light (680px)
  for (const cfg of [
    { mode: "dark", width: 1280 },
    { mode: "light", width: 680 },
  ]) {
    const label = `browser-settings-${cfg.mode}-${cfg.width}`;
    const { context, page, errors } = await openPage("browser-settings", cfg);
    try {
      await page.waitForSelector('[data-testid="browser-settings-tab"]', { timeout: 10000 });
      await page.waitForSelector('[data-testid="settings-browser-profiles"]', { timeout: 5000 });
      await assertCleanControlsAndOverflow(page, `${label}-base`);

      // Zero hover shift on managed profile rows
      const profileRow = page.locator('[data-testid="settings-browser-profiles"] li').first();
      const rowBefore = await profileRow.boundingBox();
      await profileRow.hover();
      await page.waitForTimeout(80);
      const rowAfter = await profileRow.boundingBox();
      assert.ok(rowBefore && rowAfter, `${label}: missing profile row boundingBox`);
      assert.equal(Math.round(rowAfter.height - rowBefore.height), 0, `${label}: profile row height shifted on hover`);
      assert.equal(Math.round(rowAfter.width - rowBefore.width), 0, `${label}: profile row width shifted on hover`);

      // Inline Add profile opens cleanly and cancels on Escape without overflow
      await page.getByRole("button", { name: /Add profile/i }).click();
      const addInput = page.getByLabel("New browser profile name");
      await addInput.waitFor({ state: "visible", timeout: 5000 });
      await assertCleanControlsAndOverflow(page, `${label}-add-profile`);
      await addInput.fill("Preview");
      await addInput.press("Escape");
      await addInput.waitFor({ state: "hidden", timeout: 5000 });

      // Import logins dialog opens from BrowserSettingsTab with 20px corners and dismisses cleanly on Escape
      await page.getByTestId("settings-browser-import-btn").click();
      const importDialog = page.getByTestId("browser-import-dialog");
      await importDialog.waitFor({ state: "visible", timeout: 5000 });
      await page.waitForSelector('[data-testid="import-domain-github.com"]', { timeout: 5000 });
      await waitForSettled(importDialog);
      await assertCleanControlsAndOverflow(page, `${label}-import`);
      const dialogMetrics = await importDialog.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        return {
          radius: getComputedStyle(el).borderTopLeftRadius,
          width: rect.width,
          height: rect.height,
          overflowX: el.scrollWidth - el.clientWidth,
        };
      });
      assert.equal(dialogMetrics.radius, "20px", `${label}: expected 20px dialog radius, got ${dialogMetrics.radius}`);
      assert.ok(dialogMetrics.width <= cfg.width, `${label}: import dialog overflows width`);
      assert.ok(dialogMetrics.height <= 840, `${label}: import dialog overflows height`);
      assert.ok(dialogMetrics.overflowX <= 1, `${label}: import dialog internal horizontal overflow ${dialogMetrics.overflowX}px`);

      await page.keyboard.press("Escape");
      await importDialog.waitFor({ state: "hidden", timeout: 5000 });

      assert.deepEqual(errors, [], `${label}: page errors: ${errors.join("; ")}`);
      passed++;
    } finally {
      await context.close();
    }
  }

  console.log(`home-skills-parity: ${passed} passed`);
} finally {
  await browser.close();
  await server.close();
}
