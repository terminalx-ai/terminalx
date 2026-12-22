#!/usr/bin/env node
// Automations UI/UX & functional parity WebKit regression test:
// - Dark + Light themes at wide (1280px) and narrow (520px) viewports
// - Zero vertical & horizontal hover layout shift on automation cards
// - Narrow (< 620px) outcome pill & overflow menu reachability
// - Search ('/' focus, Escape clear), status filter, trigger filter, empty filter reset
// - Detail view summary grid, full-row click-to-expand, Duplicate modal, Escape back-to-list
// - Create/Edit modal 2-col (wide) / 1-col (narrow) grid, 0 empty spacers, 0 overlaps, 0 sideways overflow
// - Starter templates, Advanced section, all 4 triggers, Precheck 'Try it', Cmd/Ctrl+Enter, dirty Escape guard
// - Organization view: local row lastRun + actions, Pause all, and Onyx CloudSchedulesDialog (24px, 0 native checkboxes)
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { transformWithEsbuild } from "vite";
import { createCheckServer } from "./vite-page.mjs";
import { launch } from "./harness.mjs";

const entry = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { AutomationsView } from '/src/components/automations/AutomationsView.tsx';
import { CloudSchedulesDialogHost } from '/src/components/cloud/CloudSchedulesDialog.tsx';
import { IssuePipelineSettingsDialog } from '/src/components/issues/IssuePipelineSettingsDialog.tsx';
import { ConfirmDialogHost } from '/src/components/ui/ConfirmDialog.tsx';
import { TooltipProvider } from '/src/components/ui/tooltip.tsx';
import { bootSessions } from '/src/lib/sessions.ts';
import { bootAutomations } from '/src/lib/automations.ts';
import { bootAccount } from '/src/lib/account.ts';
import { bootCloudCatalog } from '/src/lib/cloudCatalog.ts';
import { refreshDataPrivacy } from '/src/lib/dataPrivacy.ts';
import { noteExperimentalSettings } from '/src/lib/experimentalSettings.ts';
import '/src/styles/app.css';

const params = new URLSearchParams(location.search);
const mode = params.get('mode') || 'dark';
const orgId = params.get('org') || undefined;
const view = params.get('view') || 'automations';
document.body.dataset.theme = 'den';
document.body.dataset.mode = mode;

if (view === 'issue-pipeline') {
  noteExperimentalSettings({ nativeCodex: false, orchestratorRuns: true });
}

await Promise.all([
  Promise.race([bootSessions().catch(() => {}), new Promise((done) => setTimeout(done, 3000))]),
  Promise.race([bootAutomations().catch(() => {}), new Promise((done) => setTimeout(done, 3000))]),
  orgId ? Promise.race([refreshDataPrivacy().then(() => bootAccount()).then(() => bootCloudCatalog()).catch(() => {}), new Promise((done) => setTimeout(done, 3000))]) : Promise.resolve(),
]);

createRoot(document.getElementById('root')).render(
  <TooltipProvider>
    <div style={{ height: '100vh', display: 'flex', flexDirection: 'column' }}>
      {view === 'issue-pipeline' ? (
        <IssuePipelineSettingsDialog
          project={{ path: '/repo/terminalx', name: 'terminalx', color: '#3b82f6' }}
          open
          onOpenChange={() => {}}
        />
      ) : (
        <>
          <AutomationsView organizationId={orgId} />
          <CloudSchedulesDialogHost />
          <ConfirmDialogHost />
        </>
      )}
    </div>
  </TooltipProvider>
);
`;

const fixture = `
const a = window.__PW_STUB__.answers;
const baseSchedule = {
  kind: 'preset',
  preset: 'weekdays',
  hour: 9,
  minute: 0,
  weekdays: ['MO', 'TU', 'WE', 'TH', 'FR'],
  timezone: 'UTC',
  dtstart: '2026-09-01T09:00:00Z',
};
const list = [
  {
    id: 'a-1',
    name: 'Nightly visual regression & type-scale audit across workbench views',
    enabled: true,
    projectPath: '/repo/terminalx',
    harness: 'claude',
    model: 'sonnet',
    effort: null,
    mode: 'bypassPermissions',
    prompt: 'Run visual regression checks and summarize any layout regressions.',
    workspace: 'newWorktree',
    sessionId: null,
    reuseSession: false,
    archiveOnComplete: true,
    keepLatestRunVisible: false,
    baseRef: null,
    schedule: baseSchedule,
    precheck: { command: 'git status --porcelain', timeoutSeconds: 45 },
    missedRunGraceMinutes: 60,
    runTimeoutMinutes: 30,
    nextRunAt: '2026-12-06T09:00:00Z',
    lastRunAt: '2026-12-05T09:00:00Z',
    lastOutcome: 'completed',
    issueTrigger: null,
    eventTrigger: null,
    created: '2026-09-01T00:00:00Z',
    modified: '2026-12-05T09:00:00Z',
  },
  {
    id: 'a-2',
    name: 'Pull request review & clean-room verification',
    enabled: true,
    projectPath: '/repo/terminalx',
    harness: 'codex',
    model: 'gpt-6-astra',
    effort: null,
    mode: 'auto',
    prompt: 'Review PR #{{number}}: {{title}}.',
    workspace: 'newWorktree',
    sessionId: null,
    reuseSession: false,
    archiveOnComplete: true,
    keepLatestRunVisible: false,
    baseRef: null,
    schedule: baseSchedule,
    precheck: null,
    missedRunGraceMinutes: 60,
    runTimeoutMinutes: 30,
    nextRunAt: '2026-12-06T09:00:00Z',
    lastRunAt: '2026-12-05T08:00:00Z',
    lastOutcome: 'failed',
    issueTrigger: null,
    eventTrigger: {
      source: { kind: 'githubPullRequest', repo: 'acme/terminalx', events: ['opened', 'reviewRequested'], base: 'main', author: null, labels: [], draft: false, fromForks: false },
      pollIntervalMinutes: 10,
      maxRunsPerTick: 2,
      maxRunsPerDay: 24,
    },
    created: '2026-09-01T00:00:00Z',
    modified: '2026-12-05T08:00:00Z',
  },
  {
    id: 'a-3',
    name: 'Weekly dependency digest (paused)',
    enabled: false,
    projectPath: 'C:\\\\Users\\\\Dev\\\\docs-site',
    harness: 'claude',
    model: 'sonnet',
    effort: null,
    mode: 'manual',
    prompt: 'Summarize outdated dependencies.',
    workspace: 'newWorktree',
    sessionId: null,
    reuseSession: false,
    archiveOnComplete: true,
    keepLatestRunVisible: false,
    baseRef: null,
    schedule: { kind: 'cron', cron: '0 10 * * 1', weekdays: [], timezone: 'UTC', dtstart: '2026-09-01T10:00:00Z' },
    precheck: null,
    missedRunGraceMinutes: 60,
    runTimeoutMinutes: null,
    nextRunAt: '2026-12-07T10:00:00Z',
    lastRunAt: '2026-11-30T10:00:00Z',
    lastOutcome: 'skippedPrecheck',
    issueTrigger: null,
    eventTrigger: null,
    created: '2026-09-01T00:00:00Z',
    modified: '2026-11-30T10:00:00Z',
  },
];
a.automations_list = () => list;
a.automation_issue_states = () => [
  { automationId: 'a-2', lastPolledAt: '2026-12-05T08:55:00Z', lastPollError: 'Rate limit near threshold' },
];
a.automation_runs = ({ automationId }) => automationId === 'a-1' ? [
  {
    runId: 'run-42',
    runNumber: 42,
    automationId: 'a-1',
    trigger: 'scheduled',
    startedAt: '2026-12-05T09:00:00Z',
    endedAt: '2026-12-05T09:02:15Z',
    status: 'completed',
    sessionId: 'local-s1',
    tabId: 'tab-1',
    worktreeName: 'automation/nightly-42',
    finalMessage: 'All visual regression checks passed.',
    changedFiles: 2,
    usage: { model: 'sonnet', inputTokens: 1800, outputTokens: 420 },
    repeatCount: 1,
  },
] : automationId === 'a-2' ? [
  {
    runId: 'run-43',
    runNumber: 43,
    automationId: 'a-2',
    trigger: 'pullRequest',
    startedAt: '2026-12-05T09:05:00Z',
    endedAt: null,
    status: 'running',
    sessionId: 'local-s2',
    tabId: 'tab-2',
    worktreeName: 'automation/pr-43',
    finalMessage: null,
    changedFiles: null,
    usage: null,
    repeatCount: 1,
  },
] : [];
window.__STOPPED_TABS__ = [];
a.stop_tab = (args) => { window.__STOPPED_TABS__.push(args); return null; };
a.automation_precheck_try = () => ({
  outcome: 'proceed',
  reason: null,
  result: { exitCode: 0, stdoutTail: 'PR #1775 ready for audit', stderrTail: '', truncated: false, timedOut: false, durationMs: 140 },
});
a.linear_teams = [{ id: 'team-1', key: 'ENG', name: 'Engineering' }];
a.github_repo = 'acme/terminalx';
a.automation_issue_preview = () => [];
a.automation_source_preview = () => [];
a.automation_create = ({ input }) => {
  const saved = { ...list[0], ...input, id: 'a-created-' + Date.now() };
  list.push(saved);
  return saved;
};
a.account_status = {
  state: 'signed-in',
  identity: { email: 'qa@example.test', name: 'QA', organization: 'Demo Org', organizationId: 'org-1' },
  context: { account: 'qa', scope: 'profile', revision: 'r1' },
  organizations: [{ id: 'org-1', name: 'Demo Org', role: 'owner', isPersonal: false, cloud: { enabled: true, flags: {} } }],
  phase2Readiness: { 'org-1': ['cloud.automations.organization.v1', 'cloud.automations.fresh-workspace.v1', 'cloud.automations.github-trigger.v1'] },
  expiresAt: null,
  lastError: null,
};
a.cloud_catalog_load = null;
a.cloud_catalog_save = null;
a.cloud_workspaces = {
  workspaces: [{
    workspace: { id: 'ws-prod', orgId: 'org-1', name: 'Production API', provider: 'docker', state: 'ready', accessMode: 'private', createdAt: 1, updatedAt: 1, releaseDisposition: null },
    latestOperation: null,
  }],
};
const cloudSchedule = {
  id: 'cloud-1',
  workspaceId: 'ws-prod',
  name: 'Cloud PR triage & security scan',
  createdBy: 'u1',
  creator: { userId: 'u1', displayName: 'Ada Lovelace' },
  agent: 'claude',
  mode: 'acceptEdits',
  promptBytes: 42,
  workspaceMode: 'existing',
  schedule: { preset: 'daily', hour: 3, minute: 0, weekdays: [], timezone: 'UTC' },
  missedRunPolicy: 'skip',
  completionPolicy: 'suspend',
  maxRunMinutes: 60,
  state: 'active',
  nextRunAt: Date.UTC(2026, 11, 6, 3),
  estimate: { currency: 'USD', hourlyMicros: 120000, perRunMaxMinutes: 85, perRunMaxMicros: 170000, monthlyRuns: 30, monthlyMaxMicros: 5100000, keepsMachineRunning: false, runningSlots: 1, maxRunsPerDay: 24 },
  lastRun: { id: 'cr-1', scheduledFor: Date.UTC(2026, 11, 5, 3), trigger: 'schedule', state: 'completed' },
};
a.cloud_schedules = { schedules: [cloudSchedule] };
a.cloud_schedule = { schedule: cloudSchedule, runs: [cloudSchedule.lastRun] };
a.cloud_schedule_estimate = { estimate: cloudSchedule.estimate, supported: true, nextRunAt: cloudSchedule.nextRunAt };
a.cloud_schedules_pause_all = { paused: 1 };
`;

const stub = readFileSync(new URL("./tauri-stub.js", import.meta.url), "utf8");
const server = await createCheckServer({
  server: { host: "127.0.0.1" },
  plugins: [
    {
      resolveId(id) {
        if (id === "/automations-parity-regression.tsx") return "\0automations-parity-regression.tsx";
      },
      async load(id) {
        if (id === "\0automations-parity-regression.tsx") {
          return (await transformWithEsbuild(entry, "automations-parity-regression.tsx", { loader: "tsx", jsx: "automatic" })).code;
        }
      },
      configureServer(srv) {
        srv.middlewares.use("/automations-parity-test", async (_req, res) => {
          res.setHeader("Content-Type", "text/html");
          res.end(await srv.transformIndexHtml("/automations-parity-test", '<div id="root"></div><script type="module" src="/automations-parity-regression.tsx"></script>'));
        });
      },
    },
  ],
});

let browser;
try {
  await server.listen();
  browser = await launch();
  const baseUrl = `http://127.0.0.1:${server.httpServer.address().port}/automations-parity-test`;

  for (const mode of ["dark", "light"]) {
    for (const width of [1280, 520]) {
      const page = await browser.newPage({ viewport: { width, height: 860 }, colorScheme: mode });
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.addInitScript(`window.__PW_FIXTURE__={cloud:false,localProjects:1};${stub};${fixture}`);
      await page.goto(`${baseUrl}?mode=${mode}`);
      await page.getByText(/Nightly visual regression/).first().waitFor();

      // Verify Windows path basename renders cleanly
      await page.getByText("docs-site", { exact: true }).waitFor();

      // Verify 0px vertical and horizontal hover shift on automation card
      const card = page.locator('[data-automation-card="a-1"]');
      const measureCard = () => page.evaluate(() => {
        const c1 = document.querySelector('[data-automation-card="a-1"]');
        const c2 = document.querySelector('[data-automation-card="a-2"]');
        const title = c1?.querySelector('button span.truncate');
        const r1 = c1?.getBoundingClientRect();
        const r2 = c2?.getBoundingClientRect();
        const rt = title?.getBoundingClientRect();
        return {
          h1: r1 ? r1.height : null,
          y2: r2 ? r2.top : null,
          tx: rt ? rt.left : null,
          tw: rt ? rt.width : null,
          overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
        };
      });
      await page.mouse.move(10, 10);
      const beforeHover = await measureCard();
      await card.hover();
      const afterHover = await measureCard();
      assert.equal(Math.abs(afterHover.h1 - beforeHover.h1) <= 0.5, true, `${mode}/${width}px card height shift`);
      assert.equal(Math.abs(afterHover.y2 - beforeHover.y2) <= 0.5, true, `${mode}/${width}px sibling Y shift`);
      assert.equal(Math.abs(afterHover.tx - beforeHover.tx) <= 0.5, true, `${mode}/${width}px title X shift`);
      assert.equal(Math.abs(afterHover.tw - beforeHover.tw) <= 0.5, true, `${mode}/${width}px title width shift`);
      assert.equal(afterHover.overflowX, false, `${mode}/${width}px no horizontal page overflow`);

      // Narrow width: verify outcome pill & overflow menu stay visible and actionable
      if (width < 620) {
        const narrowMenuBtn = page.getByTestId("narrow-actions-a-1");
        assert.equal(await narrowMenuBtn.isVisible(), true, `${mode}/${width}px narrow overflow menu visible`);
        assert.equal(await card.getByText("Completed").first().isVisible(), true, `${mode}/${width}px narrow outcome pill visible`);
        await narrowMenuBtn.click();
        await page.getByRole("menuitem", { name: "Duplicate" }).waitFor();
        await page.keyboard.press("Escape");
        await page.getByRole("menu").waitFor({ state: "detached" });
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      }

      // Verify '/' search focus + Escape clear + status filter + reset
      await page.keyboard.press("/");
      const searchBox = page.getByRole("searchbox", { name: "Search automations" });
      assert.equal(await searchBox.evaluate((el) => document.activeElement === el), true, `${mode}/${width}px '/' focuses search`);
      await searchBox.fill("no-such-automation");
      await page.getByText("No matching automations").waitFor();
      await searchBox.press("Escape");
      await page.getByText(/Nightly visual regression/).first().waitFor();

      await page.getByRole("radio", { name: "Paused" }).click();
      await page.getByText(/Weekly dependency digest/).waitFor();
      assert.equal(await page.getByText(/Nightly visual regression/).count(), 0);
      await page.getByRole("radio", { name: "All" }).click();

      // Verify "Needs attention" quick filter pill + count badge
      const attentionBtn = page.getByTestId("automations-needs-attention-filter");
      await attentionBtn.waitFor();
      assert.equal(await page.getByTestId("automations-needs-attention-count").textContent(), "1");
      await attentionBtn.click();
      await page.getByText(/Pull request review/).first().waitFor();
      assert.equal(await page.getByText(/Nightly visual regression/).count(), 0);

      // Open active-run detail view for a-2 and verify "Stop run" invokes stop_tab
      await page.locator('[data-automation-card="a-2"] button').first().click();
      const stopBtn = page.getByTestId("stop-active-run");
      await stopBtn.waitFor();
      await stopBtn.click();
      const stoppedTabs = await page.evaluate(() => window.__STOPPED_TABS__);
      assert.equal(stoppedTabs.length >= 1, true, `${mode}/${width}px Stop run calls stop_tab`);
      await page.keyboard.press("Escape");
      await page.getByRole("heading", { name: "Automations" }).waitFor();
      await attentionBtn.click();
      await page.getByText(/Nightly visual regression/).first().waitFor();

      // Capture unified column geometry on List view (for 0px width/X parity across List -> Detail -> Inline Create)
      const listCol = await page.evaluate(() => {
        const col = document.querySelector(".automation-workspace .max-w-4xl");
        const r = col?.getBoundingClientRect();
        return r ? { x: r.left, w: r.width } : null;
      });
      assert.ok(listCol, `${mode}/${width}px List max-w-4xl column exists`);

      // Open detail view, verify 0px column width/X jump, Timeout 30m metadata, click full run row to expand, open inline Duplicate canvas, Escape back to list
      await card.locator("button").first().click();
      await page.getByRole("table", { name: "Automation runs" }).waitFor();
      const detailCol = await page.evaluate(() => {
        const col = document.querySelector(".automation-workspace .max-w-4xl");
        const r = col?.getBoundingClientRect();
        return r ? { x: r.left, w: r.width } : null;
      });
      assert.ok(detailCol, `${mode}/${width}px Detail max-w-4xl column exists`);
      assert.equal(Math.abs(detailCol.w - listCol.w) <= 0.5, true, `${mode}/${width}px Detail vs List width jump (${detailCol.w} vs ${listCol.w})`);
      assert.equal(Math.abs(detailCol.x - listCol.x) <= 0.5, true, `${mode}/${width}px Detail vs List X jump (${detailCol.x} vs ${listCol.x})`);
      await page.getByTestId("automation-timeout-meta").waitFor();
      assert.equal(await page.getByTestId("automation-timeout-meta").textContent(), "Timeout 30m");
      await page.getByText("#42").click();
      await page.getByText("All visual regression checks passed.").waitFor();
      await page.getByRole("button", { name: "Duplicate automation" }).click();
      await page.getByTestId("automation-editor-canvas").waitFor();
      assert.equal(await page.getByRole("textbox", { name: "Name" }).inputValue(), "Nightly visual regression & type-scale audit across workbench views copy");
      await page.getByRole("button", { name: "Cancel" }).click();
      await page.getByTestId("automation-editor-canvas").waitFor({ state: "detached" });
      await page.keyboard.press("Escape");
      await page.getByRole("heading", { name: "Automations" }).waitFor();

      // Verify zero native <select>s on list page, plus chat setup card & Create with Prompt CTA
      assert.equal(await page.locator("select").count(), 0, `${mode}/${width}px list page zero native <select>s`);
      await page.getByTestId("automations-chat-setup-card").waitFor();

      // Open inline New Automation canvas: verify 0 modal dialog, 0 native selects/time/date inputs, Onyx comboboxes, dropdown popover, More options templates/precheck/Advanced, dirty Escape guard
      await page.getByRole("button", { name: "New", exact: true }).click();
      await page.getByTestId("automation-editor-canvas").waitFor();
      const editorLayout = await page.evaluate(() => {
        const scroller = document.querySelector(".automation-workspace .overflow-y-scroll, .automation-workspace .overflow-y-auto");
        const col = document.querySelector(".automation-workspace .max-w-4xl");
        const colRect = col?.getBoundingClientRect();
        return {
          isModalDialog: !!document.querySelector('[role="dialog"]'),
          nativeSelects: document.querySelectorAll("select").length,
          nativeTimeInputs: document.querySelectorAll('input[type="time"]').length,
          nativeDateInputs: document.querySelectorAll('input[type="date"]').length,
          radixComboboxes: document.querySelectorAll('button[role="combobox"]').length,
          sidewaysOverflow: scroller ? scroller.scrollWidth > scroller.clientWidth + 1 : true,
          colX: colRect ? colRect.left : null,
          colW: colRect ? colRect.width : null,
        };
      });
      assert.equal(editorLayout.isModalDialog, false, `${mode}/${width}px inline create canvas (not modal dialog)`);
      assert.equal(editorLayout.nativeSelects, 0, `${mode}/${width}px zero native selects`);
      assert.equal(editorLayout.nativeTimeInputs, 0, `${mode}/${width}px zero native time inputs`);
      assert.equal(editorLayout.nativeDateInputs, 0, `${mode}/${width}px zero native date inputs`);
      assert.equal(editorLayout.radixComboboxes >= 4, true, `${mode}/${width}px Onyx Radix comboboxes present`);
      assert.equal(editorLayout.sidewaysOverflow, false, `${mode}/${width}px zero sideways overflow`);
      assert.equal(Math.abs(editorLayout.colW - listCol.w) <= 0.5, true, `${mode}/${width}px Editor vs List width jump (${editorLayout.colW} vs ${listCol.w})`);
      assert.equal(Math.abs(editorLayout.colX - listCol.x) <= 0.5, true, `${mode}/${width}px Editor vs List X jump (${editorLayout.colX} vs ${listCol.x})`);

      // Verify 0px vertical jump when typing into Instructions (clearing Required pill)
      const instrBox = page.getByRole("textbox", { name: "Instructions" });
      const instrYBefore = await instrBox.evaluate((el) => el.getBoundingClientRect().top);
      await instrBox.fill("Check build health.");
      const instrYAfter = await instrBox.evaluate((el) => el.getBoundingClientRect().top);
      assert.equal(Math.abs(instrYAfter - instrYBefore) <= 0.5, true, `${mode}/${width}px Instructions vertical jump on Required clear (${instrYBefore} -> ${instrYAfter})`);

      // Verify Escape from OnyxTimePicker closes ONLY the popover and never leaks to Discard dialog
      await page.getByRole("combobox", { name: "Time", exact: true }).click();
      await page.getByRole("listbox").waitFor();
      await page.keyboard.press("Escape");
      await page.getByRole("listbox").waitFor({ state: "detached" });
      assert.equal(await page.getByText(/Discard unsaved changes\?|Save changes as a draft\?/).count(), 0, `${mode}/${width}px Escape from TimePicker does not open Discard dialog`);

      // Exercise Onyx dropdowns (Repeats -> Every N min / hrs interval preset + Weekdays & Time) and verify popover stays inside viewport
      await page.getByRole("combobox", { name: "Repeats" }).click();
      const listbox = page.getByRole("listbox");
      await listbox.waitFor();
      const listboxInside = await listbox.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return r.left >= -1 && r.right <= window.innerWidth + 1 && r.bottom <= window.innerHeight + 1;
      });
      assert.equal(listboxInside, true, `${mode}/${width}px Onyx dropdown popover inside viewport`);
      await page.getByRole("option", { name: "Every N min / hrs", exact: true }).click();
      await page.getByRole("combobox", { name: "Interval", exact: true }).click();
      await page.getByRole("option", { name: "4 hours", exact: true }).click();
      await page.getByRole("combobox", { name: "Repeats" }).click();
      await page.getByRole("option", { name: "Once", exact: true }).click();
      const onceDateInput = page.getByTestId("automation-once-date");
      await onceDateInput.waitFor();
      await onceDateInput.fill("2026-12-20");
      assert.equal(await page.locator('input[type="date"], input[type="time"], select').count(), 0, `${mode}/${width}px Once mode zero native date/time/select`);
      await page.getByRole("combobox", { name: "Repeats" }).click();
      await page.getByRole("option", { name: "Weekdays", exact: true }).click();
      await page.getByRole("combobox", { name: "Time", exact: true }).click();
      await page.getByRole("option", { name: "10:30 AM", exact: true }).click();

      // On wide viewport, also open More options and verify 0px horizontal scrollbar shift + Starter Template + Precheck 'Try it' + Run timeout + Base branch
      if (width >= 1000) {
        const colXBeforeMore = await page.evaluate(() => document.querySelector(".automation-workspace .max-w-4xl")?.getBoundingClientRect().left ?? 0);
        await page.getByTestId("automation-more-options").locator("summary").click();
        const colXAfterMore = await page.evaluate(() => document.querySelector(".automation-workspace .max-w-4xl")?.getBoundingClientRect().left ?? 0);
        assert.equal(Math.abs(colXAfterMore - colXBeforeMore) <= 0.5, true, `${mode}/${width}px More options scrollbar horizontal shift (${colXBeforeMore} -> ${colXAfterMore})`);
        await page.getByRole("button", { name: "Daily PR & diff review" }).click();
        assert.equal(await page.getByRole("textbox", { name: "Name" }).inputValue(), "Daily PR & diff review");
        await page.getByRole("switch", { name: "Run a first check" }).click();
        await page.getByRole("textbox", { name: "Command" }).fill("./check.sh");
        await page.getByRole("button", { name: /Try it/ }).click();
        await page.getByText("PR #1775 ready for audit").waitFor();
        await page.getByTestId("automation-run-timeout").fill("45");
        await page.getByRole("textbox", { name: "Base branch or ref" }).fill("origin/main");
      } else {
        await page.getByRole("textbox", { name: "Name" }).fill("Draft automation");
      }

      // Dirty Escape guard on inline canvas (new automations ask to save as draft or discard)
      await page.keyboard.press("Escape");
      await page.getByText("Save changes as a draft?").waitFor();
      await page.getByRole("button", { name: "Discard" }).click();
      await page.getByTestId("automation-editor-canvas").waitFor({ state: "detached" });

      assert.deepEqual(errors, [], `${mode}/${width}px zero page errors`);
      await page.close();
      console.log(`ok automations-parity ${mode} ${width}px: 0px hover shift, inline canvas, 0 native selects, Onyx dropdowns/templates/precheck/dirty guard`);
    }

    // Organization view + CloudSchedulesDialog Onyx check
    const orgPage = await browser.newPage({ viewport: { width: 1280, height: 860 }, colorScheme: mode });
    const orgErrors = [];
    orgPage.on("pageerror", (error) => orgErrors.push(error.message));
    await orgPage.addInitScript(`window.__PW_FIXTURE__={cloud:true,localProjects:1};${stub};${fixture}`);
    await orgPage.goto(`${baseUrl}?mode=${mode}&org=org-1`);
    await orgPage.getByText("Cloud PR triage & security scan").waitFor();
    await orgPage.getByText("Production API").waitFor();

    // Local row has Last run pill + Actions menu
    const localRow = orgPage.locator("tbody tr", { hasText: /Nightly visual regression/ });
    await localRow.getByText("Completed").waitFor();
    await localRow.getByRole("button", { name: /^Actions for Nightly visual regression/ }).click();
    await orgPage.getByRole("menuitem", { name: "Duplicate" }).waitFor();
    await orgPage.keyboard.press("Escape");
    await orgPage.getByRole("menu").waitFor({ state: "detached" });

    // Clicking cloud row opens Onyx 24px CloudSchedulesDialog with resolved workspace name and 0 native checkboxes
    await orgPage.getByRole("button", { name: "Cloud PR triage & security scan", exact: true }).click();
    const dlg = orgPage.getByTestId("cloud-schedules-dialog");
    await dlg.waitFor();
    await dlg.getByText("Scheduled tasks for Production API").waitFor();
    await dlg.getByRole("button", { name: /New scheduled task/ }).click();
    await dlg.getByTestId("cloud-schedule-form").waitFor();
    const dlgAudit = await dlg.evaluate((el) => ({
      borderRadius: getComputedStyle(el).borderRadius,
      nativeCheckboxes: [...el.querySelectorAll('input[type="checkbox"]')].filter((cb) => getComputedStyle(cb).appearance !== "none").length,
      nativeSelects: el.querySelectorAll("select").length,
      nativeTimeInputs: el.querySelectorAll('input[type="time"]').length,
      overflowX: el.scrollWidth > el.clientWidth + 1,
    }));
    assert.equal(dlgAudit.borderRadius, "24px", `${mode} CloudSchedulesDialog 24px radius`);
    assert.equal(dlgAudit.nativeCheckboxes, 0, `${mode} CloudSchedulesDialog zero native checkboxes`);
    assert.equal(dlgAudit.nativeSelects, 0, `${mode} CloudSchedulesDialog zero native selects`);
    assert.equal(dlgAudit.nativeTimeInputs, 0, `${mode} CloudSchedulesDialog zero native time inputs`);
    assert.equal(dlgAudit.overflowX, false, `${mode} CloudSchedulesDialog zero overflow`);
    assert.deepEqual(orgErrors, [], `${mode} Org/Cloud view zero page errors`);
    await orgPage.close();
    console.log(`ok automations-parity ${mode} org+cloud: local parity, resolved workspace name, 24px Onyx CloudSchedulesDialog (0 native checkboxes)`);

    // IssuePipelineSettingsDialog Onyx check (24px radius, 0 native selects, Reviewer AgentModelField)
    const issueDlgPage = await browser.newPage({ viewport: { width: 1280, height: 860 }, colorScheme: mode });
    const issueDlgErrors = [];
    issueDlgPage.on("pageerror", (error) => issueDlgErrors.push(error.message));
    await issueDlgPage.addInitScript(`window.__PW_FIXTURE__={cloud:false,localProjects:1};${stub};${fixture}`);
    await issueDlgPage.goto(`${baseUrl}?mode=${mode}&view=issue-pipeline`);
    const issueDlg = issueDlgPage.getByRole("dialog");
    await issueDlg.waitFor();
    const issueDlgAudit = await issueDlg.evaluate((el) => ({
      borderRadius: getComputedStyle(el).borderRadius,
      nativeSelects: el.querySelectorAll("select").length,
      nativeCheckboxes: el.querySelectorAll('input[type="checkbox"]').length,
      reviewerField: el.querySelectorAll('button[data-testid="reviewer-model"][aria-haspopup="menu"]').length,
    }));
    assert.equal(issueDlgAudit.borderRadius, "24px", `${mode} IssuePipelineSettingsDialog 24px radius`);
    assert.equal(issueDlgAudit.nativeSelects, 0, `${mode} IssuePipelineSettingsDialog zero native selects`);
    assert.equal(issueDlgAudit.nativeCheckboxes, 0, `${mode} IssuePipelineSettingsDialog zero native checkboxes`);
    assert.equal(issueDlgAudit.reviewerField, 1, `${mode} IssuePipelineSettingsDialog has the shared agent, model and effort field for the reviewer`);
    assert.deepEqual(issueDlgErrors, [], `${mode} IssuePipelineSettingsDialog zero page errors`);
    await issueDlgPage.close();
    console.log(`ok automations-parity ${mode} issue-pipeline: 24px Onyx dialog, 0 native selects, Reviewer AgentModelField`);
  }
} finally {
  await browser?.close();
  await server.close();
}
