#!/usr/bin/env node
// The top of the Changes view: one line on where the branch stands and one next step, in every state, in the side
// panel's own widths, dark and light. MERGE_PATH_SHOTS=<dir> also saves a capture of each state.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";

const entry = `
const comments = [
  { id: 'c1', revision: 1, base: 'base', path: 'src/lib/overviewSort.ts', side: 'after', startLine: 4, endLine: 4, lineText: 'x', note: 'Keep the sort stable for equal dates.', sent: false, outdated: false },
  { id: 'c2', revision: 1, base: 'base', path: 'src/lib/prefs.ts', side: 'after', startLine: 9, endLine: 9, lineText: 'x', note: 'Name this for what it does.', sent: false, outdated: false },
];
window.__TAURI_INTERNALS__ = { transformCallback: () => 0, invoke: async (command, args) => command === 'review_comments' ? (location.search.includes('comments') ? comments : []) : new Promise(() => {}) };
import React from 'react';
import { createRoot } from 'react-dom/client';
import { TooltipProvider } from '/src/components/ui/tooltip.tsx';
import { ChangesPanel } from '/src/components/changes/ChangesPanel.tsx';
import { BRANCH_STATES } from '/src/lib/branchStep.ts';
import { fixChecksLabel, noteBranchStep } from '/src/lib/branchStepView.ts';
import '/src/styles/app.css';
const params = new URLSearchParams(location.search);
document.documentElement.setAttribute('data-theme', 'den');
document.documentElement.setAttribute('data-mode', params.get('mode'));
const state = params.get('state');
const failing = state === 'checksFailing';
const check = (name, state, summary = null) => ({ name, state, summary, url: null, actions: null });
const checks = [check('build / tauri-universal', failing ? 'failure' : 'success', failing ? '3 errors' : null), check('test / macos-14', failing ? 'failure' : state === 'checksPending' ? 'in_progress' : 'success', failing ? '2 tests failing' : null), check('typecheck', 'success')];
const hasPr = !['noPr', 'uncommitted', 'ahead'].includes(state);
const action = BRANCH_STATES[state].action;
window.ran = 0;
noteBranchStep('s1', { state, action, label: failing ? fixChecksLabel(2) : BRANCH_STATES[state].label, enabled: !!action, busy: false, error: null, notice: null, run: () => { window.ran++; },
  snapshot: { state, base: 'origin/main', behindUpstream: false, pr: hasPr ? { number: 212, url: 'https://github.com/acme/app/pull/212', headSha: 'abc', state: 'OPEN', checks } : null } });
const files = [['src/components/dashboard/OverviewTable.tsx', 'modified', 62, 9], ['src/lib/overviewSort.ts', 'added', 48, 0], ['src/lib/overviewSort.test.ts', 'added', 71, 0], ['src/lib/prefs.ts', 'modified', 6, 0]]
  .map(([path, status, additions, deletions]) => ({ path, status, additions, deletions, blobHash: path }));
const source = {
  key: 'webkit:merge-path', cloud: false, canWrite: true,
  branches: async () => [{ name: 'raccoon/overview', current: true, remote: false }, { name: 'main', current: false, remote: false }],
  logCommits: async () => [], reviewRange: async () => ({ base: 'base', head: 'head', target: 'origin/main' }), changesBetween: async () => files,
  fileContentsAt: async () => ({ before: 'a', after: 'x' }), discard: async () => {}, errorMessage: String,
};
createRoot(document.getElementById('root')).render(<TooltipProvider><div className="bg-background text-foreground" style={{ height: '100vh' }}><ChangesPanel source={source} sessionId="s1" reviewTabId="t1" events={[]} version={0} active live={false} /></div></TooltipProvider>);
`;

const { transformWithEsbuild } = await import("vite");
const { createCheckServer } = await import("./vite-page.mjs");
const server = await createCheckServer({ server: { host: "127.0.0.1", hmr: false }, plugins: [{
  resolveId(id) { if (id === "/merge-path.tsx") return "\0merge-path.tsx"; },
  async load(id) { if (id === "\0merge-path.tsx") return (await transformWithEsbuild(entry, "merge-path.tsx", { loader: "tsx", jsx: "automatic" })).code; },
  configureServer(server) {
    server.middlewares.use("/merge-path-test", async (_request, response) => {
      response.setHeader("Content-Type", "text/html");
      response.end(await server.transformIndexHtml("/merge-path-test", '<div id="root"></div><script type="module" src="/merge-path.tsx"></script>'));
    });
  },
}] });
await server.listen();

const STATES = {
  uncommitted: ["Changes not committed yet", "Commit and push"], noPr: ["Pushed, no pull request yet", "Create PR"], ahead: ["Commits not pushed yet", "Push"],
  behind: ["Behind main", "Pull latest"], conflicts: ["Conflicts with main", "Resolve conflicts"], checksFailing: ["2 checks failed", "Fix 2 failing checks"],
  checksPending: ["Waiting for checks", null], reviewRequired: ["Can’t merge yet", null], changesRequested: ["A reviewer asked for changes", "Address review"],
  draft: ["Draft pull request", "Mark ready"], ready: ["Ready to merge", "Merge"],
};
const shots = process.env.MERGE_PATH_SHOTS;
if (shots) await mkdir(shots, { recursive: true });
let browser;
try {
  const url = `http://127.0.0.1:${server.httpServer.address().port}/merge-path-test`;
  const { launch } = await import("./harness.mjs");
  browser = await launch();
  for (const mode of ["dark", "light"]) {
    const page = await browser.newPage({ viewport: { width: 420, height: 620 } });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    for (const [state, [title, action]] of Object.entries(STATES)) {
      await page.goto(`${url}?state=${state}&mode=${mode}${state === "ready" ? "&comments" : ""}`);
      const path = page.getByTestId("merge-path");
      await path.waitFor();
      await page.getByText("0 of 4 viewed").waitFor();
      assert.equal(await path.getByTestId("merge-path-title").textContent(), title);
      if (action) {
        await path.getByRole("button", { name: action, exact: true }).click();
        assert.equal(await page.evaluate(() => window.ran), 1, `${state}: the step runs once`);
      }
      for (const width of [420, 320]) {
        await page.setViewportSize({ width, height: 620 });
        const shape = await path.evaluate((node) => ({
          solid: document.querySelectorAll(".tx-control-solid").length,
          inside: [...node.querySelectorAll("*")].every((el) => el.getBoundingClientRect().right <= innerWidth + 0.5),
          top: node.getBoundingClientRect().top,
        }));
        assert.equal(shape.solid, action ? 1 : 0, `${state} at ${width}: one solid button, and none while there is only waiting to do`);
        assert(shape.inside && shape.top === 0, `${state} at ${width}: ${JSON.stringify(shape)}`);
      }
      await page.setViewportSize({ width: 420, height: 620 });
      if (state === "ready") {
        const bar = page.getByTestId("review-comments-bar");
        await bar.getByText("2 review comments", { exact: true }).waitFor();
        await bar.getByRole("button", { name: "Add all to chat" }).waitFor();
      }
      if (shots) await page.screenshot({ path: `${shots}/${state}-${mode}.png` });
    }
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log(`ok ${Object.keys(STATES).length} states say where the branch stands and offer one step, at 420 and 320 wide, dark and light`);
} finally { await browser?.close(); await server.close(); }
