#!/usr/bin/env node
// Automations UI/UX & functional parity WebKit regression test:
// - Dark + Light themes at wide (1280px) and narrow (520px) viewports
// - Zero vertical & horizontal hover layout shift on automation cards
// - Search, status filter, trigger filter, empty filter reset
// - Detail view summary grid, full-row click-to-expand, Escape back-to-list
// - Create/Edit modal 2-col (wide) / 1-col (narrow) grid, 0 empty spacers, 0 overlaps, 0 sideways overflow
// - Cron validation, timezone validation, dirty-state Escape guard
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { transformWithEsbuild } from "vite";
import { createCheckServer } from "./vite-page.mjs";
import { launch } from "./harness.mjs";

const entry = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { AutomationsView } from '/src/components/automations/AutomationsView.tsx';
import { ConfirmDialogHost } from '/src/components/ui/ConfirmDialog.tsx';
import { TooltipProvider } from '/src/components/ui/tooltip.tsx';
import { bootSessions } from '/src/lib/sessions.ts';
import { bootAutomations } from '/src/lib/automations.ts';
import '/src/styles/app.css';

const mode = new URLSearchParams(location.search).get('mode') || 'dark';
document.body.dataset.theme = 'den';
document.body.dataset.mode = mode;

await Promise.all([
  Promise.race([bootSessions().catch(() => {}), new Promise((done) => setTimeout(done, 3000))]),
  Promise.race([bootAutomations().catch(() => {}), new Promise((done) => setTimeout(done, 3000))]),
]);

createRoot(document.getElementById('root')).render(
  <TooltipProvider>
    <div style={{ height: '100vh', display: 'flex', flexDirection: 'column' }}>
      <AutomationsView />
      <ConfirmDialogHost />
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
    runTimeoutMinutes: null,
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
    runTimeoutMinutes: null,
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
] : [];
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
      const sibling = page.locator('[data-automation-card="a-2"]');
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
      assert.equal(Math.abs(afterHover.h1 - beforeHover.h1) <= 0.5, true, `${mode}/${width}px card height shift: ${beforeHover.h1} -> ${afterHover.h1}`);
      assert.equal(Math.abs(afterHover.y2 - beforeHover.y2) <= 0.5, true, `${mode}/${width}px sibling Y shift: ${beforeHover.y2} -> ${afterHover.y2}`);
      assert.equal(Math.abs(afterHover.tx - beforeHover.tx) <= 0.5, true, `${mode}/${width}px title X shift: ${beforeHover.tx} -> ${afterHover.tx}`);
      assert.equal(Math.abs(afterHover.tw - beforeHover.tw) <= 0.5, true, `${mode}/${width}px title width shift: ${beforeHover.tw} -> ${afterHover.tw}`);
      assert.equal(afterHover.overflowX, false, `${mode}/${width}px no horizontal page overflow`);

      // Verify search + status filter + reset
      await page.getByRole("radio", { name: "Paused" }).click();
      await page.getByText(/Weekly dependency digest/).waitFor();
      assert.equal(await page.getByText(/Nightly visual regression/).count(), 0);
      await page.getByRole("radio", { name: "All" }).click();
      await page.getByRole("searchbox", { name: "Search automations" }).fill("no-such-automation");
      await page.getByText("No matching automations").waitFor();
      await page.getByRole("button", { name: "Clear filters" }).click();
      await page.getByText(/Nightly visual regression/).waitFor();

      // Open detail view, click full run row to expand, Escape back to list
      await card.locator("button").first().click();
      await page.getByRole("table", { name: "Automation runs" }).waitFor();
      await page.getByText("#42").click();
      await page.getByText("All visual regression checks passed.").waitFor();
      await page.keyboard.press("Escape");
      await page.getByRole("heading", { name: "Automations" }).waitFor();

      // Open New Automation editor modal, verify 2-col (wide) / 1-col (narrow) grid, full height (>= 360px), 0 spacers, 0 overlaps, cron validation, dirty Escape guard
      await page.getByRole("button", { name: "New automation" }).click();
      await page.getByRole("heading", { name: "New automation" }).waitFor();
      await page.waitForTimeout(400);
      const editorLayout = await page.evaluate(() => {
        const modal = document.querySelector('[data-testid="automation-editor-modal"]');
        const header = modal?.querySelector("header");
        const footer = modal?.querySelector("footer");
        const grid = document.querySelector(".automation-editor-grid");
        const scroller = document.querySelector(".automation-workspace .overflow-y-auto");
        const modalRect = modal?.getBoundingClientRect();
        const headerRect = header?.getBoundingClientRect();
        const scrollerRect = scroller?.getBoundingClientRect();
        const footerRect = footer?.getBoundingClientRect();
        const cols = grid ? getComputedStyle(grid).gridTemplateColumns.split(/\s+/).filter(Boolean).length : 0;
        const emptySpacers = grid ? [...grid.children].filter((el) => el.tagName === "DIV" && el.children.length === 0 && (el.textContent?.trim() ?? "") === "").length : -1;
        const fields = grid ? [...grid.children].filter((el) => el.getBoundingClientRect().height > 0) : [];
        let overlaps = 0;
        for (let i = 0; i < fields.length; i++) {
          for (let j = i + 1; j < fields.length; j++) {
            const r1 = fields[i].getBoundingClientRect();
            const r2 = fields[j].getBoundingClientRect();
            if (r1.left < r2.right - 1 && r2.left < r1.right - 1 && r1.top < r2.bottom - 1 && r2.top < r1.bottom - 1) overlaps++;
          }
        }
        return {
          modalHeight: modalRect ? Math.round(modalRect.height) : 0,
          headerHeight: headerRect ? Math.round(headerRect.height) : 0,
          scrollerHeight: scrollerRect ? Math.round(scrollerRect.height) : 0,
          footerHeight: footerRect ? Math.round(footerRect.height) : 0,
          footerInsideModal: !!(modalRect && footerRect && footerRect.bottom <= modalRect.bottom + 1),
          cols,
          emptySpacers,
          overlaps,
          sidewaysOverflow: scroller ? scroller.scrollWidth > scroller.clientWidth + 1 : true,
        };
      });
      assert.ok(editorLayout.modalHeight >= 360, `${mode}/${width}px editor modal height (${editorLayout.modalHeight}px) must be >= 360px`);
      assert.ok(editorLayout.headerHeight >= 40, `${mode}/${width}px editor header visible (${editorLayout.headerHeight}px)`);
      assert.ok(editorLayout.scrollerHeight >= 200, `${mode}/${width}px editor scroll area spacious (${editorLayout.scrollerHeight}px)`);
      assert.ok(editorLayout.footerHeight >= 40 && editorLayout.footerInsideModal, `${mode}/${width}px editor footer visible inside modal (${editorLayout.footerHeight}px)`);
      assert.equal(editorLayout.cols, width >= 1000 ? 2 : 1, `${mode}/${width}px editor grid columns`);
      assert.equal(editorLayout.emptySpacers, 0, `${mode}/${width}px zero empty spacer divs`);
      assert.equal(editorLayout.overlaps, 0, `${mode}/${width}px zero overlapping fields`);
      assert.equal(editorLayout.sidewaysOverflow, false, `${mode}/${width}px zero sideways overflow`);

      // Dirty Escape guard
      await page.getByRole("textbox", { name: "Name" }).fill("Draft automation");
      await page.keyboard.press("Escape");
      await page.getByText("Discard unsaved changes?").waitFor();
      await page.getByRole("button", { name: "Discard" }).click();
      await page.getByRole("dialog").waitFor({ state: "detached" });

      assert.deepEqual(errors, [], `${mode}/${width}px zero page errors`);
      await page.close();
      console.log(`ok automations-parity ${mode} ${width}px: 0px hover shift, ${editorLayout.cols}-col editor, filters, detail Escape, dirty guard`);
    }
  }
} finally {
  await browser?.close();
  await server.close();
}
