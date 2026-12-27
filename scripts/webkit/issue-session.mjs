#!/usr/bin/env node
// Synthetic issue starts in WebKit: wrapping controls, keyboard selection,
// the chosen model/effort in the resulting session, and the issue's pipeline
// on its page. No tracker is contacted.
// pnpm build && node scripts/webkit/issue-session.mjs
// Set ISSUE_SESSION_SHOTS to also save screenshots.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { LEGACY_SIDEBAR_SCRIPT, launch, report, serve } from "./harness.mjs";

const stub = await readFile(new URL("./tauri-stub.js", import.meta.url), "utf8");
const shots = process.env.ISSUE_SESSION_SHOTS;
const server = await serve();
const browser = await launch();
let failed = 0;
const localCases = shots
  ? ["light", "dark"].flatMap((mode) => ["github", "linear"].flatMap((provider) => [1100, 800].map((width) => [mode, provider, width])))
  : [["dark", "github", 1100], ["light", "linear", 800]];
const cloudCases = shots
  ? ["light", "dark"].flatMap((mode) => [1100, 800].map((width) => [mode, width]))
  : [["dark", 1100], ["light", 800]];
try {
  for (const [mode, provider, width] of localCases) {
      const page = await browser.newPage({ viewport: { width, height: 700 } });
      const setup = ({ mode, provider }) => {
        localStorage.setItem("raccoon.mode", mode);
        localStorage.setItem("raccoon.prefs", JSON.stringify({ panelOpen: false, lastAgent: "claude", issueProvider: provider }));
        const answers = window.__PW_STUB__.answers;
        const issue = {
          provider, id: provider === "github" ? "42" : "linear-42",
          identifier: provider === "github" ? "#42" : "DEMO-42",
          number: 42,
          title: "Add keyboard navigation to the demo list",
          url: `https://example.test/${provider}/42`, state: "Open", stateType: "open",
          labels: [], updatedAt: "2026-10-01T00:00:00Z",
          body: "Synthetic issue: support arrow keys in the demo list and preserve focus after selection.",
        };
        const model = (harness, id, label, efforts, defaultEffort) => ({ harness, id, label, efforts, defaultEffort, isDefault: true, acceptsImages: true, upgrade: null, description: null });
        Object.assign(answers, {
          list_harnesses: [{ id: "claude", name: "Claude Code", available: true }, { id: "codex", name: "Codex", available: true }],
          list_models: [model("claude", "opus", "Opus", ["low", "high", "max"], "high"), model("codex", "gpt-6-astra", "GPT-6 Astra", ["low", "medium", "high"], "medium")],
          gh_available: true, github_repo: "demo/project", linear_status: { connected: true }, linear_teams: [],
          issues_list: [issue], issue_details: issue,
          issue_comments: { comments: [{ id: "c1", author: { id: "kim", name: "kim", login: "kim" }, body: "Synthetic comment: keep Home and End working too.", createdAt: "2026-10-01T00:00:00Z", viewerCanEdit: false, viewerCanDelete: false }], nextCursor: null },
          preview_workspace_name: "demo-workspace",
          ticket_claim_take: null, work_status: { isRepo: true, dirty: false, branch: "main", defaultBranch: "main", head: "abc" },
          load_tab_events: [],
          send_message: (args) => {
            window.__FIRST_PROMPT__ = args.text;
            return { events: [] };
          },
          // What was switched in the form is kept with the session before anything starts.
          set_session_auto_pr: (args) => { window.__KEPT_CHOICE__ = args; return null; },
          // The pipeline starts with the session and answers with what the author must be told.
          issue_pipeline_start: (args) => {
            window.__PIPELINE_START__ = args;
            window.__PIPELINE__ = {
              id: "demo-pipeline", projectPath: "/repos/p0",
              issue: { provider, id: issue.id, identifier: issue.identifier, title: issue.title, url: issue.url },
              branch: "demo-issue",
              author: { sessionId: args.sessionId, tabId: args.tabId }, reviewer: null,
              autoMerge: !!args.autoMerge, stopped: false, stage: "work", state: "working", reason: null,
              note: "The author session is working on the issue.", pr: null, round: 0, maxRounds: 3,
              reviewCommit: null, verdict: null, securityAreas: [], merged: null,
              events: [{ at: "2026-10-01T00:00:00Z", stage: "work", kind: "started", message: `Session started on ${issue.identifier} ${issue.title}.`, sessionId: args.sessionId }],
              created: "2026-10-01T00:00:00Z", modified: "2026-10-01T00:00:00Z",
            };
            return { pipeline: window.__PIPELINE__, authorBrief: "End every reply with a status block." };
          },
          update_project: ({ path, patch }) => {
            window.__PROJECT_PATCH__ = { path, patch };
            return { path, name: "local-0", kind: "git", ...patch };
          },
          issue_pipeline_act: () => window.__PIPELINE__,
          issue_pipeline_set_resolve_conflicts: (args) => {
            window.__RESOLVE_CHOICE__ = args;
            return (window.__PIPELINE__ = { ...window.__PIPELINE__, resolveConflicts: args.value });
          },
          issue_pipeline_set_auto_merge: (args) => (window.__PIPELINE__ = { ...window.__PIPELINE__, autoMerge: args.value }),
          create_session: ({ req }) => {
            window.__ISSUE_REQUEST__ = req;
            return {
              id: "demo-session", ...req, cwd: "/repos/p0/demo-worktree", branch: "demo-issue", worktreeRemoved: false,
              created: "2026-10-01T00:00:00Z", modified: "2026-10-01T00:00:00Z", archived: false, pinned: false,
              tabs: [{ id: "demo-tab", ...req.tab, status: "idle", created: "", modified: "" }],
            };
          },
        });
      };
      await page.addInitScript(`window.__PW_FIXTURE__ = { cloud: false, localProjects: 1 };\n${LEGACY_SIDEBAR_SCRIPT}\n${stub}\n(${setup})(${JSON.stringify({ mode, provider })});`);
      await page.goto(server.url);
      await page.getByRole("button", { name: /^Issues/ }).click();
      await page.getByText("Add keyboard navigation to the demo list", { exact: true }).click();
      await page.getByText(/^Synthetic issue:/).waitFor();
      // Agent, model, effort and permissions sit behind one button; every choice is made by keyboard. The shared picker
      // (44fda3e4d) lists the three side by side: an agent keeps it open, a model or an effort closes it.
      const agentMenu = page.getByTestId("agent-menu");
      await agentMenu.focus();
      await page.keyboard.press("Enter");
      await page.getByRole("menuitem", { name: "Codex", exact: true }).focus();
      await page.keyboard.press("Enter");
      await page.getByRole("menuitemradio", { name: "GPT-6 Astra", exact: true }).waitFor();
      const menu = await page.getByRole("menu").last().boundingBox();
      await page.getByRole("menuitemradio", { name: "GPT-6 Astra", exact: true }).focus();
      await page.keyboard.press("Enter");
      await agentMenu.focus();
      await page.keyboard.press("Enter");
      await page.getByRole("menuitemradio", { name: "High", exact: true }).focus();
      await page.keyboard.press("Enter");
      assert.equal(await page.getByTestId("agent-effort").textContent(), "High");
      assert.equal(await page.getByTestId("agent-model").textContent(), "GPT-6 Astra");
      const layout = await page.getByTestId("issue-start-row").evaluate((row) => {
        const bounds = row.getBoundingClientRect();
        const boxes = [...row.querySelectorAll("button")].map((node) => node.getBoundingClientRect());
        return {
          text: row.textContent,
          agentMenus: row.querySelectorAll('[data-testid="agent-menu"]').length,
          allControls: boxes.length,
          inside: boxes.every((box) => box.left >= bounds.left - 1 && box.right <= bounds.right + 1),
          overlaps: boxes.some((box, index) => boxes.slice(index + 1).some((other) => box.left < other.right && box.right > other.left && box.top < other.bottom && box.bottom > other.top)),
          scrolls: row.scrollWidth > row.clientWidth,
        };
      });
      failed += report(`${mode}, ${provider}, ${width}px`, {
        "the agent button, the options with what they are set to, and Start session fit": layout.agentMenus === 1 && layout.allControls === 3 && layout.text.includes("New branch, merges when green") && layout.inside && !layout.overlaps && !layout.scrolls,
        "the model menu fits within the viewport": !!menu && menu.x >= 0 && menu.x + menu.width <= width,
      }, layout);
      // The automation group unfolds under the start row, and must fit it: both label texts, switches and cleanup link.
      await page.getByRole("button", { name: /^Session options/ }).click();
      const automation = page.getByRole("group", { name: "Session automation", exact: true });
      const startRow = await automation.evaluate((pane) => {
        const bounds = pane.getBoundingClientRect();
        const boxes = [...pane.querySelectorAll("label, label > *, p, button")].map((node) => node.getBoundingClientRect());
        const buttons = [...pane.querySelectorAll("button")].map((node) => node.getBoundingClientRect());
        return {
          inside: boxes.every((box) => box.left >= bounds.left - 1 && box.right <= bounds.right + 1),
          overlaps: buttons.some((box, index) => buttons.slice(index + 1).some((other) => box.left < other.right && box.right > other.left && box.top < other.bottom && box.bottom > other.top)),
          scrolls: pane.scrollWidth > pane.clientWidth,
          inViewport: bounds.left >= 0 && bounds.right <= window.innerWidth,
          switches: [...pane.querySelectorAll('[role="switch"]')].map((toggle) => [toggle.getAttribute("aria-label"), toggle.getAttribute("aria-checked")]),
          cleanup: pane.textContent.includes("Workspace kept after merge"),
        };
      });
      // An issue starts set to resolve conflicts and merge when green (#700).
      assert.deepEqual(startRow.switches, [["Resolve conflicts automatically", "true"], ["Merge when green", "true"]]);
      failed += report(`${mode}, ${provider}, ${width}px`, {
        "both automation switches and cleanup setting fit without overlaps": startRow.inside && startRow.inViewport && !startRow.overlaps && !startRow.scrolls && startRow.cleanup,
      }, startRow);
      // Turned off for this launch only; resolving conflicts stays on.
      await automation.getByRole("switch", { name: "Merge when green", exact: true }).click();
      await page.getByRole("button", { name: "Session options: New branch, opens a pull request", exact: true }).click();
      // The thread sits under the description, inside the same pane, without a sideways scroll.
      await page.getByText("Synthetic comment: keep Home and End working too.", { exact: true }).waitFor();
      const thread = await page.getByRole("region", { name: "Comments", exact: true }).evaluate((section) => {
        const pane = section.parentElement.parentElement;
        const bounds = pane.getBoundingClientRect();
        const parts = [...section.querySelectorAll("li, li > *")].map((node) => node.getBoundingClientRect());
        return { inside: parts.every((box) => box.left >= bounds.left - 1 && box.right <= bounds.right + 1), scrolls: pane.scrollWidth > pane.clientWidth, items: section.querySelectorAll("li").length };
      });
      failed += report(`${mode}, ${provider}, ${width}px`, {
        "the comment thread fits the detail pane": thread.items === 1 && thread.inside && !thread.scrolls,
      }, thread);
      if (shots) await page.screenshot({ path: join(shots, `issue-${mode}-${provider}-${width}.png`) });
      await page.getByRole("button", { name: "Start session", exact: true }).click();
      const notice = page.getByRole("status").filter({ hasText: "Session started" });
      await notice.waitFor();
      assert.ok((await notice.textContent()).includes(`${provider === "github" ? "#42" : "DEMO-42"} Add keyboard navigation to the demo list`));
      assert.equal(await notice.getByRole("img", { name: "Codex", exact: true }).count(), 1);
      assert.equal(await page.getByTestId("issues-view").isVisible(), true);
      assert.equal(await page.getByTestId("issue-detail").getByText(/^Synthetic issue:/).isVisible(), true);
      await page.getByRole("button", { name: "Open session", exact: true }).waitFor();
      const req = await page.evaluate(() => window.__ISSUE_REQUEST__);
      // The saved preferences hold no mode: the session starts where a fresh profile does, Ask every time (PRO-162).
      assert.deepEqual(req.tab, { harness: "codex", model: "gpt-6-astra", effort: "high", permissionMode: "manual" });
      assert.equal(req.issue.provider, provider);
      assert.equal(req.projectPath, "/repos/p0");
      assert.equal(req.useWorktree, true);
      failed += report(`${mode}, ${provider}, ${width}px`, { "the created session shows the selected model and effort": true });
      // The pipeline started for that session, with the switch as it was left, and the author was told how to hand over.
      const started = await page.evaluate(() => ({ start: window.__PIPELINE_START__, prompt: window.__FIRST_PROMPT__ }));
      assert.deepEqual(started.start, { sessionId: "demo-session", tabId: "demo-tab", autoMerge: false });
      assert.ok(started.prompt.startsWith(`Work on ${provider === "github" ? "GitHub" : "Linear"} issue `), started.prompt);
      assert.ok(started.prompt.endsWith("\n\nEnd every reply with a status block."), started.prompt);
      assert.ok(started.prompt.includes("## Comments\n\n**kim** (2026-10-01):\nSynthetic comment: keep Home and End working too."), started.prompt);
      assert.deepEqual(await page.evaluate(() => window.__RESOLVE_CHOICE__), { id: "demo-pipeline", value: true });
      failed += report(`${mode}, ${provider}, ${width}px`, {
        "the first prompt is sent while Issues stays open with a started notice and Open session": await page.getByTestId("issues-view").isVisible() && !!started.prompt,
      });
      await notice.click();
      await notice.waitFor({ state: "detached" });
      await page.getByTitle("Model: GPT-6 Astra · High", { exact: true }).waitFor();
      await page.getByTestId("session-pipeline").waitFor();
      failed += report(`${mode}, ${provider}, ${width}px`, {
        "the session header says where its pipeline stands": (await page.getByTestId("session-pipeline").textContent()).trim() === "Working",
      });
      if (shots) await page.screenshot({ path: join(shots, `issue-session-${mode}-${provider}-${width}.png`) });

      // Back on the issue: its pipeline, as the review left it. The findings
      // and the long reason are the widest things this pane ever holds.
      await page.evaluate(() => {
        const commit = "1111111111111111111111111111111111111111";
        window.__PIPELINE__ = {
          ...window.__PIPELINE__,
          stage: "review", state: "needsYou", round: 3, reviewCommit: commit,
          reviewer: { sessionId: "demo-reviewer", tabId: "demo-tab" },
          reason: { kind: "roundLimit", rounds: 3, count: 2, worst: "high" },
          note: "Still not clean after 3 reviews: 2 findings of medium severity or higher remain (worst: high).",
          pr: { number: 7, url: "https://example.test/pull/7", base: "main" },
          verdict: {
            commit, decision: "changes", securityPass: "flagged", round: 3, at: "2026-10-01T00:10:00Z",
            checks: "notRun", checksNote: "the build waited on a file lock held by a cargo check that outlived its editor, so no test ran",
            findings: [
              { severity: "high", title: "Focus is lost when the list re-renders after a selection", file: "src/components/demo/VeryLongDirectoryName/AnotherDirectory/DemoListWithKeyboardNavigation.tsx", line: 128, detail: "The selected row is re-created, so document.activeElement falls back to the body and the next arrow key does nothing.", security: false },
              { severity: "medium", title: "Token read from localStorage without a check", file: "src/lib/demoAuth.ts", line: 9, security: true },
              { severity: "nit", title: "Unused import", security: false },
            ],
          },
          events: [
            ...window.__PIPELINE__.events,
            { at: "2026-10-01T00:02:00Z", stage: "pullRequest", kind: "pullRequest", message: "Opened pull request #7. Merging it closes the issue.", url: "https://example.test/pull/7" },
            { at: "2026-10-01T00:10:00Z", stage: "review", kind: "needsYou", message: "Still not clean after 3 reviews: 2 findings of medium severity or higher remain (worst: high)." },
          ],
        };
        window.__PW_STUB__.emit("issue_pipeline", window.__PIPELINE__);
      });
      await page.getByRole("button", { name: /^Issues/ }).click();
      await page.getByText("Add keyboard navigation to the demo list", { exact: true }).first().click();
      const panel = page.getByTestId("issue-pipeline");
      await panel.waitFor();
      // With a session on the issue there are three buttons beside the worktree
      // choice: they must not be drawn over its words in the narrow pane.
      const startRowAgain = await page.getByTestId("issue-start-row").evaluate((row) => {
        const bounds = row.getBoundingClientRect();
        const label = row.querySelector('[aria-label^="Session options"]').getBoundingClientRect();
        const buttons = [...row.querySelectorAll('button:not([aria-label^="Session options"])')].map((button) => button.getBoundingClientRect());
        const crosses = (a, b) => a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5;
        return {
          buttons: buttons.length,
          overLabel: buttons.some((button) => crosses(button, label)),
          overEachOther: buttons.some((button, index) => buttons.slice(index + 1).some((other) => crosses(button, other))),
          inside: [label, ...buttons].every((box) => box.left >= bounds.left - 1 && box.right <= bounds.right + 1),
          scrolls: row.scrollWidth > row.clientWidth,
        };
      });
      failed += report(`${mode}, ${provider}, ${width}px`, {
        "the agent button, Open session and Start session sit beside the options, not over them": startRowAgain.buttons === 3 && !startRowAgain.overLabel && !startRowAgain.overEachOther && startRowAgain.inside && !startRowAgain.scrolls,
      }, startRowAgain);
      if (shots) await page.screenshot({ path: join(shots, `issue-pipeline-top-${mode}-${provider}-${width}.png`) });
      await panel.getByRole("button", { name: /^Record/ }).click();
      await panel.getByRole("list", { name: "Record" }).waitFor();
      const pipelineLayout = await panel.evaluate((node) => {
        const bounds = node.getBoundingClientRect();
        const boxes = [...node.querySelectorAll("button, li, label, p")].map((child) => child.getBoundingClientRect());
        const buttons = [...node.querySelectorAll("button")].map((child) => child.getBoundingClientRect());
        return {
          scrolls: node.scrollWidth > node.clientWidth,
          inside: boxes.every((box) => box.left >= bounds.left - 1 && box.right <= bounds.right + 1),
          overlaps: buttons.some((box, index) => buttons.slice(index + 1).some((other) => box.left < other.right && box.right > other.left && box.top < other.bottom && box.bottom > other.top)),
          stages: node.querySelectorAll('ol[aria-label="Stages"] > li').length,
          findings: [...node.querySelectorAll("ul > li")].map((item) => item.textContent.slice(0, 14)),
          switches: document.querySelectorAll('[role="switch"][aria-label="Merge when green"]').length,
          checks: node.querySelector('[data-testid="pipeline-review-checks"]')?.textContent ?? null,
        };
      });
      failed += report(`${mode}, ${provider}, ${width}px`, {
        "the pipeline panel fits the detail pane with its findings and record open": !pipelineLayout.scrolls && pipelineLayout.inside && !pipelineLayout.overlaps,
        "it shows the five stages and the open findings, worst first": pipelineLayout.stages === 5 && pipelineLayout.findings.join("|") === "highFocus is l|medium · secur|nitUnused impo",
        "the issue has one merge switch, the pipeline's": pipelineLayout.switches === 1,
        "it says the review was by reading only": pipelineLayout.checks?.startsWith("Reviewed by reading only, tests not run: the build waited") === true,
        "it says Needs you, in the list and on the page": (await page.getByText("Needs you", { exact: true }).count()) === 2,
        "the way forward is offered and a merge is not": (await panel.getByRole("button", { name: "Review once more", exact: true }).count()) === 1 && (await panel.getByRole("button", { name: "Merge", exact: true }).count()) === 0,
      }, pipelineLayout);
      if (shots) await page.screenshot({ path: join(shots, `issue-pipeline-${mode}-${provider}-${width}.png`) });

      // The final review passed, and the branch then moved with a commit of
      // its own (#947): the reason says so, not "still asks for changes",
      // and the one way on is another review of the new head. The record
      // keeps the earlier move that only merged main and carried the verdict.
      await page.evaluate(() => {
        const reviewed = "1111111111111111111111111111111111111111";
        const merged = "2222222222222222222222222222222222222222";
        const head = "3333333333333333333333333333333333333333";
        const note = "The branch moved to 3333333333 after the final review (3 of 3) approved 1111111111, and that review does not carry to the new head: 3333333333 is a commit of its own, not a merge of the base branch. Allow one more review of the new head.";
        window.__PIPELINE__ = {
          ...window.__PIPELINE__,
          stage: "merge", state: "needsYou", round: 3, reviewCommit: merged,
          reason: { kind: "movedAfterFinalReview", reviewed, head, rounds: 3, why: "3333333333 is a commit of its own, not a merge of the base branch" },
          note,
          verdict: {
            commit: merged, carriedFrom: reviewed, decision: "merge", securityPass: "notNeeded", round: 3, at: "2026-10-01T00:20:00Z",
            checks: "notRun", checksNote: "the reviewer's checks passed on 1111111111, before the merge of main, and have not run since",
            findings: [],
          },
          events: [
            ...window.__PIPELINE__.events.filter((event) => event.kind !== "needsYou"),
            { at: "2026-10-01T00:15:00Z", stage: "review", kind: "verdict", message: "Review 3 of 3 of 1111111111: merge, no findings. The reviewer's checks passed.", commit: reviewed },
            { at: "2026-10-01T00:20:00Z", stage: "merge", kind: "verdictCarried", message: "The branch moved to 2222222222 with a clean merge of main and nothing else, and the pull request's change against main is the same as at 1111111111: review 3 of 3 carries forward to the new head.", commit: merged },
            { at: "2026-10-01T00:30:00Z", stage: "merge", kind: "needsYou", message: note },
          ],
        };
        window.__PW_STUB__.emit("issue_pipeline", window.__PIPELINE__);
      });
      await panel.getByRole("button", { name: "Review the new head once more", exact: true }).waitFor();
      const movedLayout = await panel.evaluate((node) => {
        const bounds = node.getBoundingClientRect();
        const boxes = [...node.querySelectorAll("button, li, label, p")].map((child) => child.getBoundingClientRect());
        const buttons = [...node.querySelectorAll("button")].map((child) => child.getBoundingClientRect());
        return {
          scrolls: node.scrollWidth > node.clientWidth,
          inside: boxes.every((box) => box.left >= bounds.left - 1 && box.right <= bounds.right + 1),
          overlaps: buttons.some((box, index) => buttons.slice(index + 1).some((other) => box.left < other.right && box.right > other.left && box.top < other.bottom && box.bottom > other.top)),
          text: node.textContent,
        };
      });
      failed += report(`${mode}, ${provider}, ${width}px`, {
        "a move after the final review fits the detail pane": !movedLayout.scrolls && movedLayout.inside && !movedLayout.overlaps,
        "it says the final review approved the old head and why it does not carry": movedLayout.text.includes("after the final review (3 of 3) approved 1111111111") && !movedLayout.text.includes("still asks for changes"),
        "the record shows the verdict carried over the merge of main": movedLayout.text.includes("review 3 of 3 carries forward to the new head"),
        "the one way on is another review of the new head, and a merge is not offered": (await panel.getByRole("button", { name: "Review the new head once more", exact: true }).count()) === 1 && (await panel.getByRole("button", { name: "Merge", exact: true }).count()) === 0,
      }, { scrolls: movedLayout.scrolls, inside: movedLayout.inside, overlaps: movedLayout.overlaps });
      if (shots) {
        await panel.evaluate((node) => node.scrollIntoView({ block: "start" }));
        await page.screenshot({ path: join(shots, `issue-pipeline-moved-${mode}-${provider}-${width}.png`) });
      }

      // The project's own settings for all of this, from the project menu. Since
      // the chat-first sidebar (#484) the project is a group named after it, with
      // its fold button first in its row; the row's buttons are not drawn until it is hovered.
      await page.getByRole("group", { name: "local-0", exact: true }).locator("[data-row-trigger]").first().hover();
      await page.getByRole("button", { name: "Project menu for local-0", exact: true }).click();
      await page.getByRole("menuitem", { name: "Autopilot…", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Autopilot · local-0", exact: true });
      await dialog.waitFor();
      await dialog.getByRole("switch", { name: "A person does the merge", exact: true }).click();
      const saved = await page.evaluate(() => window.__PROJECT_PATCH__);
      assert.equal(saved.path, "/repos/p0");
      assert.deepEqual(saved.patch.issuePipeline, {
        enabled: true, maxResolutions: 3, requirePerson: true, maxRounds: 3, mergeMethod: "merge",
        protected: { migrations: true, deploy: true, security: true, paths: [] }, ignoredChecks: [],
      });
      await dialog.getByTestId("autopilot-more-options").locator("summary").click();
      const dialogLayout = await dialog.evaluate((node) => {
        const bounds = node.getBoundingClientRect();
        const switches = Object.fromEntries([...node.querySelectorAll('[role="switch"]')].map((toggle) => [toggle.getAttribute("aria-label"), `${toggle.getAttribute("aria-checked")}${toggle.disabled ? " disabled" : ""}`]));
        // What each choice shows, and whether it can be changed.
        const defaults = Object.fromEntries([...node.querySelectorAll('[role="radiogroup"]')].map((group) => [group.getAttribute("aria-label"), `${group.querySelector('[aria-checked="true"]')?.textContent}${group.getAttribute("aria-disabled") === "true" ? " disabled" : ""}`]));
        const controls = [...node.querySelectorAll('[role="switch"], [role="radiogroup"], textarea, input')].map((child) => child.getBoundingClientRect());
        return {
          inWindow: bounds.left >= 0 && bounds.right <= window.innerWidth && bounds.top >= 0 && bounds.bottom <= window.innerHeight,
          inside: controls.every((box) => box.left >= bounds.left && box.right <= bounds.right),
          scrollsSideways: node.scrollWidth > node.clientWidth,
          controls: controls.length,
          switches,
          defaults,
        };
      });
      if (shots) await page.screenshot({ path: join(shots, `issue-pipeline-settings-${mode}-${provider}-${width}.png`) });
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "detached" });
      // A dialog opened from a menu must hand the page back when it closes.
      const released = await page.evaluate(() => getComputedStyle(document.body).pointerEvents !== "none");
      failed += report(`${mode}, ${provider}, ${width}px`, {
        "the project's pipeline settings open from its menu, fit the window and save each change": dialogLayout.inWindow && dialogLayout.inside && !dialogLayout.scrollsSideways && dialogLayout.controls === 15,
        // Saved, and shown as saved: the switch that was turned on is on, and the mode it overrides cannot be changed.
        "the switch that was turned on reads on, and the mode it overrides is held": dialogLayout.switches["A person does the merge"] === "true" && dialogLayout.defaults["When a run is ready to merge"] === "Auto disabled",
        "conflicts are still resolved for sessions from issues": dialogLayout.defaults["Resolve conflicts automatically"] === "My sessions",
        "closing the settings leaves the page usable": released,
      }, { ...dialogLayout, released });

      // The merge closes the issue and the tracker stops listing it. It stays
      // below the list for its pipeline, and its page says what the tracker says now.
      await page.evaluate(() => {
        const answers = window.__PW_STUB__.answers;
        answers.issue_details = { ...answers.issue_details, state: "Closed", stateType: "completed" };
        answers.issues_list = [];
        window.__PIPELINE__ = { ...window.__PIPELINE__, stage: "merge", state: "merged", reason: null, note: "TerminalX merged pull request #7 at abc1234 into main." };
        window.__PW_STUB__.emit("issue_pipeline", window.__PIPELINE__);
      });
      // In a narrow window the list is behind the issue.
      const back = page.getByRole("button", { name: "Back to issues", exact: true });
      const narrow = await back.isVisible();
      if (narrow) await back.click();
      await page.getByRole("button", { name: "Refresh", exact: true }).click();
      const unlisted = page.getByTestId("issues-unlisted");
      await unlisted.waitFor();
      if (narrow) await unlisted.getByRole("button").first().click();
      await page.getByText("Closed", { exact: true }).waitFor();
      const unlistedLayout = await unlisted.evaluate((node) => {
        const column = node.parentElement.getBoundingClientRect();
        const heading = node.querySelector("h3").getBoundingClientRect();
        const row = node.querySelector("button");
        const box = row.getBoundingClientRect();
        const empty = [...node.parentElement.children].find((child) => child.textContent === "No open issues match.")?.getBoundingClientRect();
        return {
          inside: [heading, box].every((part) => part.left >= column.left && part.right <= column.right),
          stacked: empty != null && empty.bottom <= heading.top && heading.bottom <= box.top,
          row: row.textContent,
          page: document.querySelector("[data-testid=issue-pipeline]")?.textContent.slice(0, 6),
        };
      });
      if (shots) await page.screenshot({ path: join(shots, `issue-pipeline-merged-${mode}-${provider}-${width}.png`) });
      failed += report(`${mode}, ${provider}, ${width}px`, {
        "an issue its merge closed stays below the list, under its own heading, and nothing overlaps": unlistedLayout.inside && unlistedLayout.stacked,
        "its row says where the pipeline stands and claims no state of the issue": /Merged$/.test(unlistedLayout.row) && !/Open|Closed/.test(unlistedLayout.row),
        "its page stays open on the record of the merge": unlistedLayout.page === "Merged",
      }, unlistedLayout);
      await page.close();
  }

  // A cloud project (#433): its issues in the same view, a start row that says
  // where the session goes, and its pipeline as the workspace last reported it,
  // asleep and at Ready to merge, with no switch and a Merge that is the reader's.
  for (const [mode, width] of cloudCases) {
      const page = await browser.newPage({ viewport: { width, height: 700 } });
      const setup = ({ mode }) => {
        const PROJECT = "cloud:org-a:github.com/demo/api";
        localStorage.setItem("raccoon.mode", mode);
        localStorage.setItem("raccoon.prefs", JSON.stringify({ panelOpen: false, lastAgent: "claude", issueProvider: "github", issueCloudProject: PROJECT }));
        const answers = window.__PW_STUB__.answers;
        const now = Date.now();
        const issue = {
          provider: "github", id: "42", identifier: "#42", number: 42, title: "Add keyboard navigation to the demo list",
          url: "https://github.com/demo/api/issues/42", state: "Open", stateType: "open", labels: [], updatedAt: "2026-10-01T00:00:00Z",
          body: "Synthetic issue: support arrow keys in the demo list and preserve focus after selection.",
        };
        const commit = "1111111111111111111111111111111111111111";
        const pipeline = {
          id: "cloud-pipeline", projectPath: "/workspace", cloud: true,
          issue: { provider: "github", id: "42", identifier: "#42", title: issue.title, url: issue.url },
          branch: "raccoon/42-add-keyboard-navigation", author: { sessionId: "s-author", tabId: "t1" }, reviewer: { sessionId: "s-reviewer", tabId: "t2" },
          autoMerge: false, stopped: false, stage: "merge", state: "readyToMerge", reason: { kind: "cloudWorkspace" },
          note: "Reviewed, checks passed. A cloud workspace does not merge by itself: merge it from the issue page, with your own GitHub sign-in, or on GitHub.",
          pr: { number: 7, url: "https://github.com/demo/api/pull/7", base: "main" }, round: 1, maxRounds: 3, reviewCommit: commit,
          verdict: { commit, decision: "merge", securityPass: "notNeeded", round: 1, at: "2026-10-01T00:10:00Z", findings: [{ severity: "low", title: "The arrow keys could also wrap around at the ends of the list", security: false }] },
          securityAreas: [], merged: null,
          events: [{ at: "2026-10-01T00:00:00Z", stage: "work", kind: "started", message: "Session started on #42 Add keyboard navigation to the demo list.", sessionId: "s-author" }],
          created: "2026-10-01T00:00:00Z", modified: "2026-10-01T00:10:00Z",
        };
        const workspace = { workspace: { id: "w-api", orgId: "org-a", name: "demo-api", provider: "box", state: "suspended", accessMode: "private", createdAt: 1, updatedAt: now, releaseDisposition: null, authority: "manage", you: { role: "manager", canApprove: true, canManageShares: true }, repositories: [{ identity: "github.com/demo/api", fullName: "demo/api", cloneUrl: "https://github.com/demo/api.git", primary: true }] }, latestOperation: null };
        const org = answers.cloud_catalog_load.orgs["org-a"];
        org.workspaces = [workspace];
        org.pipelines = { "w-api": { pipelines: [pipeline], at: now - 2 * 3600 * 1000 } };
        answers.cloud_workspaces = { workspaces: [workspace], quota: { used: 1, limit: 3 } };
        Object.assign(answers, {
          gh_available: true, github_repo: "demo/api", linear_status: { connected: false },
          issues_list: [issue], issue_details: issue, issue_comments: { comments: [], nextCursor: null },
          list_models: [{ harness: "claude", id: "opus", label: "Opus", efforts: ["high"], defaultEffort: "high", isDefault: true, acceptsImages: true, upgrade: null, description: null }],
        });
      };
      await page.addInitScript(`window.__PW_FIXTURE__ = { cloud: true, localProjects: 1 };\n${LEGACY_SIDEBAR_SCRIPT}\n${stub}\n(${setup})(${JSON.stringify({ mode })});`);
      await page.goto(server.url);
      await page.getByRole("button", { name: /^Issues/ }).click();
      // The cloud project is offered under its organization, beside this computer's.
      await page.getByRole("button", { name: "demo/api", exact: true }).click();
      const offered = await page.getByRole("group", { name: "Cloud · Demo" }).getByRole("menuitem", { name: "demo/api" }).count();
      await page.keyboard.press("Escape");
      await page.getByText("Add keyboard navigation to the demo list", { exact: true }).first().click();
      await page.getByText(/^Synthetic issue:/).waitFor();
      const panel = page.getByTestId("issue-pipeline");
      await panel.waitFor();
      const startRow = await page.getByTestId("issue-start-row").evaluate((row) => {
        const bounds = row.getBoundingClientRect();
        const where = [...row.querySelectorAll("span")].find((node) => node.textContent === "In a cloud VM").getBoundingClientRect();
        const buttons = [...row.querySelectorAll("button")].map((button) => button.getBoundingClientRect());
        const crosses = (a, b) => a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5;
        return {
          text: row.textContent,
          buttons: buttons.length,
          overWhere: buttons.some((button) => crosses(button, where)),
          inside: [where, ...buttons].every((box) => box.left >= bounds.left - 1 && box.right <= bounds.right + 1),
          scrolls: row.scrollWidth > row.clientWidth,
          worktreeSwitch: row.querySelector('[role="switch"]') != null,
        };
      });
      const cloudLayout = await panel.evaluate((node) => {
        const pane = node.parentElement;
        const bounds = node.getBoundingClientRect();
        const boxes = [...node.querySelectorAll("button, li, p")].map((child) => child.getBoundingClientRect());
        const buttons = [...node.querySelectorAll("button")].map((child) => child.getBoundingClientRect());
        return {
          scrolls: pane.scrollWidth > pane.clientWidth || node.scrollWidth > node.clientWidth,
          inside: boxes.every((box) => box.left >= bounds.left - 1 && box.right <= bounds.right + 1),
          overlaps: buttons.some((box, index) => buttons.slice(index + 1).some((other) => box.left < other.right && box.right > other.left && box.top < other.bottom && box.bottom > other.top)),
          asleep: node.querySelector('[data-testid="pipeline-asleep"]')?.textContent ?? null,
          personMerges: node.querySelector('[data-testid="pipeline-cloud-merge"]') != null,
          switches: document.querySelectorAll('[role="switch"][aria-label="Merge when green"]').length,
        };
      });
      if (shots) await page.screenshot({ path: join(shots, `issue-cloud-${mode}-${width}.png`) });
      failed += report(`cloud, ${mode}, ${width}px`, {
        "the cloud project is offered under its organization": offered === 1,
        "the start row says the session goes to a new worktree of a cloud VM, and its button sits beside that": /In a cloud VM/.test(startRow.text) && !startRow.worktreeSwitch && startRow.buttons >= 1 && !startRow.overWhere && startRow.inside && !startRow.scrolls,
        "the cloud pipeline fits the pane, says its VM is asleep and that a person merges": !cloudLayout.scrolls && cloudLayout.inside && !cloudLayout.overlaps && /asleep/.test(cloudLayout.asleep ?? "") && cloudLayout.personMerges,
        "there is no switch to merge by itself, and Merge is offered": cloudLayout.switches === 0 && (await panel.getByRole("button", { name: "Merge", exact: true }).count()) === 1,
      }, { startRow, cloudLayout });
      await page.close();
  }
  // Work through a scrolled Linear list in one visit, with three independent notices.
  const batch = await browser.newPage({ viewport: { width: 1100, height: 700 } });
  const setupBatch = () => {
    localStorage.setItem("raccoon.prefs", JSON.stringify({ panelOpen: false, issueProvider: "linear", lastAgent: "claude" }));
    const answers = window.__PW_STUB__.answers;
    answers.list_projects.projects[0].issuePipeline = { enabled: false };
    const issues = Array.from({ length: 30 }, (_, index) => ({
      provider: "linear", id: `batch-${index + 1}`, identifier: `BATCH-${index + 1}`, number: index + 1,
      title: `Batch issue ${index + 1}`, url: `https://linear.app/demo/issue/BATCH-${index + 1}`,
      state: "Todo", stateType: "open", labels: [], updatedAt: new Date().toISOString(), body: `Batch description ${index + 1}`,
    }));
    window.__BATCH_PROMPTS__ = [];
    window.__BATCH_CREATED__ = [];
    Object.assign(answers, {
      gh_available: true, github_repo: "demo/project", linear_status: { connected: true }, linear_teams: [],
      issues_list: issues, issue_details: ({ id }) => issues.find((issue) => issue.id === id),
      issue_comments: { comments: [], nextCursor: null }, load_tab_events: [],
      preview_workspace_name: "batch-workspace",
      ticket_claim_take: null, work_status: { isRepo: true, dirty: false, branch: "main", defaultBranch: "main", head: "abc" },
      create_session: ({ req }) => {
        const id = `${req.issue.id}-${window.__BATCH_CREATED__.length + 1}`;
        const session = {
          ...req, id, cwd: `/repos/p0/${id}`, branch: id,
          worktreeRemoved: false, created: new Date().toISOString(), modified: new Date().toISOString(), archived: false, pinned: false,
          tabs: [{ ...req.tab, id: `${id}-tab`, status: "idle", created: "", modified: "" }],
        };
        window.__BATCH_CREATED__.push(session);
        return session;
      },
      send_message: (args) => { window.__BATCH_PROMPTS__.push(args); return { events: [] }; },
    });
  };
  await batch.addInitScript(`window.__PW_FIXTURE__ = { cloud: false, localProjects: 1 };\n${LEGACY_SIDEBAR_SCRIPT}\n${stub}\n(${setupBatch})();`);
  await batch.goto(server.url);
  await batch.getByRole("button", { name: /^Issues/ }).click();
  await batch.getByRole("searchbox", { name: "Search issues", exact: true }).fill("batch");
  await batch.locator('[data-issue-row="linear:batch-28"]').waitFor();
  const chooseWorkFilter = async (name) => {
    await batch.getByRole("button", { name: /^Filter/ }).click();
    await batch.getByRole("button", { name: /^Working on it: / }).click();
    await batch.getByRole("dialog", { name: "Filter by who is working" }).getByRole("radio", { name, exact: true }).click();
    await batch.getByRole("dialog", { name: "Filter issues" }).waitFor();
    await batch.keyboard.press("Escape");
    await batch.getByRole("dialog", { name: "Filter issues" }).waitFor({ state: "detached" });
  };
  await chooseWorkFilter("Nobody yet");
  for (const number of [28, 29, 30]) {
    const row = batch.locator(`[data-issue-row="linear:batch-${number}"]`);
    await row.click();
    await batch.getByText(`Batch description ${number}`, { exact: true }).waitFor();
    const before = await row.evaluate((node) => {
      let list = node.parentElement;
      while (list && !list.classList.contains("overflow-y-scroll")) list = list.parentElement;
      return { scroll: list.scrollTop, rows: [...list.querySelectorAll("[data-issue-row]")].map((row) => row.dataset.issueRow) };
    });
    assert.ok(before.scroll > 0);
    await batch.getByRole("button", { name: "Start session", exact: true }).click();
    await batch.getByRole("status").filter({ hasText: `BATCH-${number} Batch issue ${number}` }).waitFor();
    assert.equal(await batch.getByRole("status").filter({ hasText: "Session started" }).count(), number - 27);
    assert.equal(await row.getAttribute("aria-current"), "true");
    assert.equal(await batch.getByRole("searchbox", { name: "Search issues", exact: true }).inputValue(), "batch");
    assert.deepEqual(await row.evaluate((node) => {
      let list = node.parentElement;
      while (list && !list.classList.contains("overflow-y-scroll")) list = list.parentElement;
      return { scroll: list.scrollTop, rows: [...list.querySelectorAll("[data-issue-row]")].map((row) => row.dataset.issueRow) };
    }), before);
    await batch.getByRole("button", { name: "Open session", exact: true }).waitFor();
  }
  assert.equal((await batch.evaluate(() => window.__BATCH_PROMPTS__)).length, 3);
  failed += report("Linear batch", { "three starts under Nobody working preserve the list, search, selection and scroll and send three prompts": true });
  await batch.getByRole("button", { name: "Refresh", exact: true }).click();
  for (const number of [28, 29, 30]) await batch.locator(`[data-issue-row="linear:batch-${number}"]`).waitFor({ state: "detached" });
  failed += report("Linear batch", { "an explicit refresh releases the retained rows": true });
  for (const number of [28, 29, 30]) {
    const noticeStack = batch.locator("[data-notice-stack]");
    if ((await noticeStack.getAttribute("data-notice-stack-state")) === "collapsed") {
      await noticeStack.hover();
      await batch.waitForFunction(() => document.querySelector("[data-notice-stack]")?.getAttribute("data-notice-stack-state") === "expanded");
    }
    const notice = batch.getByRole("status").filter({ hasText: `BATCH-${number} Batch issue ${number}` });
    await notice.click();
    await notice.waitFor({ state: "detached" });
    const headerTitle = batch.locator('main header [data-testid="session-title"], main header [data-testid="session-branch"]').first();
    await headerTitle.waitFor();
    const headerInfo = `${await headerTitle.textContent() ?? ""}\n${await headerTitle.getAttribute("title") ?? ""}`;
    assert.ok(headerInfo.includes(`BATCH-${number} Batch issue ${number}`));
    await batch.getByRole("button", { name: /^Issues/ }).click();
  }
  failed += report("Linear batch", { "each notice opens its own session and disappears": true });

  // Starting again without a pipeline must replace the panel's older local target.
  await batch.locator('[data-issue-row="linear:batch-30"]').click();
  await batch.getByText("Batch description 30", { exact: true }).waitFor();
  await batch.getByRole("button", { name: "Start session", exact: true }).click();
  await batch.getByRole("button", { name: "Start anyway", exact: true }).click();
  const latestNotice = batch.getByRole("status").filter({ hasText: "BATCH-30 Batch issue 30" });
  await latestNotice.waitFor();
  await latestNotice.getByRole("button", { name: "Dismiss", exact: true }).click();
  await chooseWorkFilter("Nobody yet");
  await batch.locator('[data-issue-row="linear:batch-30"]').waitFor({ state: "detached" });
  await chooseWorkFilter("Anyone or nobody");
  await chooseWorkFilter("Nobody yet");
  assert.equal(await batch.locator('[data-issue-row="linear:batch-30"]').count(), 0);
  const latestCwd = await batch.evaluate(() => window.__BATCH_CREATED__.at(-1).cwd);
  await batch.getByRole("button", { name: "Open session", exact: true }).click();
  const latestHeader = batch.locator('main header [data-testid="session-title"], main header [data-testid="session-branch"]').first();
  await latestHeader.waitFor();
  assert.ok((await latestHeader.getAttribute("title")).includes(latestCwd));
  failed += report("Linear batch", { "filter changes release retained rows and Open session targets Start anyway's newest local work after dismissing its notice": true });

  for (const pipelinesEnabled of [false, true]) {
    await batch.getByRole("button", { name: /^Issues/ }).click();
    await batch.evaluate((pipelinesEnabled) => {
      const stub = window.__PW_STUB__;
      stub.answers.list_projects.projects[0].issuePipeline = { enabled: pipelinesEnabled };
      stub.emit("projects_changed", null);
      const old = window.__BATCH_CREATED__.find((session) => session.issue.id === "batch-30");
      const pipeline = {
        id: "older-batch-pipeline", projectPath: old.projectPath, issue: old.issue, branch: old.branch,
        author: { sessionId: old.id, tabId: old.tabs[0].id }, reviewer: null,
        autoMerge: false, stopped: false, stage: "work", state: "working", reason: null,
        note: "An older pipeline still exists.", pr: null, round: 0, maxRounds: 3,
        reviewCommit: null, verdict: null, securityAreas: [], merged: null, events: [],
        created: old.created, modified: old.modified,
      };
      stub.answers.issue_pipelines_list = [pipeline];
      stub.emit("issue_pipeline", pipeline);
    }, pipelinesEnabled);
    await batch.locator('[data-issue-row="linear:batch-30"]').click();
    await batch.getByTestId("issue-pipeline").getByText("An older pipeline still exists.", { exact: true }).waitFor();
    if (pipelinesEnabled) {
      const options = batch.getByRole("button", { name: /^Session options/ });
      if (await options.getAttribute("aria-expanded") === "false") await options.click();
      const worktree = batch.getByRole("switch", { name: "Start issue in a new worktree", exact: true });
      if (await worktree.getAttribute("aria-checked") === "true") await worktree.click();
      assert.equal(await worktree.getAttribute("aria-checked"), "false");
    }
    await batch.getByRole("button", { name: "Start session", exact: true }).click();
    await batch.getByRole("button", { name: "Start anyway", exact: true }).click();
    const notice = batch.getByRole("status").filter({ hasText: "BATCH-30 Batch issue 30" });
    await notice.waitFor();
    await notice.getByRole("button", { name: "Dismiss", exact: true }).click();
    const created = await batch.evaluate(() => window.__BATCH_CREATED__.at(-1));
    assert.equal(created.useWorktree, !pipelinesEnabled);
    await batch.getByRole("button", { name: "Open session", exact: true }).click();
    const openedHeader = batch.locator('main header [data-testid="session-title"], main header [data-testid="session-branch"]').first();
    await openedHeader.waitFor();
    assert.ok((await openedHeader.getAttribute("title")).includes(created.cwd));
    await batch.getByRole("button", { name: /^Issues/ }).click();
    await batch.locator('[data-issue-row="linear:batch-30"]').click();
    await batch.getByRole("button", { name: "Open session", exact: true }).click();
    await openedHeader.waitFor();
    assert.ok((await openedHeader.getAttribute("title")).includes(created.cwd));
    failed += report(`Linear batch, ${pipelinesEnabled ? "worktrees off" : "pipelines disabled"}`, { "Open session prefers the new work over an older pipeline, including after returning to Issues": true });
  }
  await batch.close();
} finally {
  await browser.close();
  server.close();
}
process.exitCode = failed ? 1 : 0;
