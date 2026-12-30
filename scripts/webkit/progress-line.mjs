#!/usr/bin/env node
// The standing line over the message box ("done, open, next") in the built app and a real WebKit: one line in a wide and
// a narrow window, light and dark, its steps in the fold, and no room taken when there is nothing to say.
//   pnpm build && node scripts/webkit/run-all.mjs progress-line
//   WEBKIT_LAYOUT_SCREENSHOTS=/path/to/dir node scripts/webkit/progress-line.mjs   (keeps the pictures)
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { launch, open, report, serve } from "./harness.mjs";

const NOW = "2026-12-08T10:00:00.000Z";
const shots = process.env.WEBKIT_LAYOUT_SCREENSHOTS;
// Pictures of a build from before the line: nothing to measure in it.
const picturesOnly = process.env.PROGRESS_LINE_PICTURES_ONLY === "1";

function setup({ mode, state }) {
  if (!window.__PW_STUB__) return;
  const { answers } = window.__PW_STUB__;
  localStorage.setItem("raccoon.mode", mode);
  localStorage.setItem("raccoon.prefs", JSON.stringify({ sidebarOpen: false, panelOpen: false, lastAgent: "claude", tabStrip: true, animations: false, foldToolCalls: true }));
  const now = Date.now();
  const at = (minsAgo) => new Date(now - minsAgo * 60_000).toISOString();
  const working = state === "working" || state === "old" || state === "run";
  answers.list_harnesses = [{ id: "claude", name: "Claude Code", available: true }];
  answers.list_projects = { projects: [{ path: "/repos/example", name: "example", kind: "git" }], lastSelected: "/repos/example" };
  const session = {
    id: "progress", title: "Mend the date parser", projectPath: "/repos/example", cwd: "/repos/example/.worktrees/dates", worktreeName: "dates", branch: "mend-dates",
    worktreeRemoved: false, created: at(90), modified: at(1), lastMessageAt: at(1), hasMessages: true, archived: false, pinned: false, activeTab: "progress-tab",
    tabs: [{ id: "progress-tab", title: "Mend the date parser", titlePinned: true, harness: "claude", model: "claude-opus-5-5", permissionMode: "default", status: working ? "in_progress" : "completed", created: at(90), modified: at(1) }],
  };
  if (state === "facts" || state === "done") session.rowStatus = {
    tabs: [{ status: "completed" }], branch: "mend-dates", work: "committed",
    branchStatus: { branch: "mend-dates", checked: true, headMatches: true, pr: { number: 12, state: "OPEN", draft: false, mergeable: "MERGEABLE", mergeStateStatus: "BLOCKED", checks: state === "done" ? "SUCCESS" : "PENDING", inMergeQueue: false } },
  };
  answers.list_sessions = [session];
  answers.list_workspaces = [{ path: session.cwd, name: "dates", branch: "mend-dates", head: "a".repeat(40), isMain: false, managed: true, uncommitted: 0, additions: 0, deletions: 0, unpushed: 0, ahead: 0, behind: 0 }];
  for (const [name, answer] of Object.entries({ list_models: [], session_summaries: [], chats_dir: "/Chats", set_active_tab: null, tab_pane: null, pane_agents: [], ensure_tab_started: null, pty_shells: [], pty_detach_all: null, browser_pages: [], turn_checkpoint: null })) answers[name] = answer;

  let seq = 0;
  const events = [];
  const add = (mins, payload) => events.push({ id: `e${++seq}`, sessionId: "progress", tabId: "progress-tab", harness: "claude", seq, ts: at(mins), payload });
  const run = (mins, name, toolType, input, text = "ok") => {
    const callId = `c${seq}`;
    add(mins, { type: "tool_call_started", callId, name, toolType, input });
    add(mins, { type: "tool_call_completed", callId, result: { text, isError: false } });
  };
  const titles = ["Read the parser", "Find the fault", "Write a failing test", "Mend the parser", "Run every test", "Update the guide", "Open a pull request"];
  const plan = (mins, done) => run(mins, "TodoWrite", "plan", { todos: titles.map((content, i) => ({ content, status: i < done ? "completed" : i === done ? "in_progress" : "pending" })) });
  add(60, { type: "user_message", text: "Dates with a time zone are read one day too early. Find out why and mend it.", queued: false });
  add(60, { type: "turn_started" });
  if (state === "facts") run(8, "Bash", "shell", { command: "pnpm vitest run src/dates.test.ts" }, "12 passed");
  else if (state !== "nothing" && state !== "run") plan(state === "old" ? 35 : 6, state === "done" ? 7 : 3);
  add(5, { type: "assistant_text", text: "The parser drops the offset before it rounds to the day. I keep the offset now and round afterwards." });
  if (!working) add(4, { type: "turn_completed", status: "ok", durationMs: 90_000 });
  answers.load_tab_events = () => events;
  if (state === "run") {
    answers.experimental_settings = { ...answers.experimental_settings, orchestratorRuns: true };
    const piece = (id, title, state) => ({ id, title, brief: {}, owns: [], dependsOn: [], doneChecks: [], agent: "claude", model: "", readsUntrusted: false, attempts: 1, state });
    answers.orchestration_run_for_session = {
      id: "run-1", lead: { sessionId: "progress", tabId: "progress-tab" }, projectPath: "/repos/example", goal: "Mend the dates", state: "running", budget: {}, workerMode: "default",
      created: at(50), modified: at(2), inTurn: 2, ready: [], waiting: [], estimate: null, unestimated: 4,
      pieces: [piece("a", "Parser", "done"), piece("b", "Calendar view", "running"), piece("c", "Reminders", "running"), piece("d", "Guide", "queued")],
    };
  }
}

const EXPECTED = {
  working: "Working · 3 of 7 done · Now: Mend the parser",
  old: /^Working · 3 of 7 done · Now: Mend the parser · Steps unchanged since \d/,
  open: "Ended · 3 of 7 done, 4 open · Next: Mend the parser",
  done: "Done · All 7 steps done · PR #12 open, checks passed",
  facts: /^Ended · PR #12 checks running · Tests passed at \d/,
  run: "Working · Run: 1 of 4 done, 2 under way · Now: Calendar view and 1 more · 2 agents working",
  nothing: null,
};

const server = await serve();
const browser = await launch();
let failed = 0;
try {
  if (shots) await mkdir(shots, { recursive: true });
  for (const [size, viewport] of Object.entries({ wide: { width: 1280, height: 760 }, narrow: { width: 460, height: 760 } })) {
    for (const mode of ["light", "dark"]) {
      for (const [state, expected] of Object.entries(EXPECTED)) {
        const errors = [];
        const page = await open(browser, server.url, { cloud: false, localProjects: 1 }, viewport, { colorScheme: mode, now: NOW, extra: `(${setup})(${JSON.stringify({ mode, state })});` });
        page.on("pageerror", (error) => errors.push(error.message));
        await page.waitForFunction(() => window.__PW_STUB__.listeners("open_session") > 0, null, { timeout: 30_000 });
        await page.evaluate(() => window.__PW_STUB__.emit("open_session", { sessionId: "progress" }));
        await page.getByText("The parser drops the offset").first().waitFor();
        const line = page.getByTestId("progress-line");
        const picture = (name) => shots && page.screenshot({ path: join(shots, `${name}-${size}-${mode}.png`) });
        if (picturesOnly) { await page.waitForTimeout(300); await picture(state); await page.close(); continue; }
        if (expected) await line.waitFor();
        else await page.waitForTimeout(300);
        await page.evaluate(() => document.fonts.ready);
        await picture(state);
        const seen = await page.evaluate(() => {
          const line = document.querySelector('[data-testid="progress-line"]');
          const composer = document.querySelector("[data-composer-box]").getBoundingClientRect();
          const row = line?.querySelector("button, [title]");
          return {
            text: row?.getAttribute("title") ?? null,
            height: line?.getBoundingClientRect().height ?? 0,
            cut: line ? line.scrollWidth > line.clientWidth + 1 : false,
            over: line ? line.getBoundingClientRect().bottom > composer.top + 1 : false,
            overlap: row ? [...row.children].map((part) => part.getBoundingClientRect()).filter((box) => box.width).some((box, i, all) => i > 0 && box.left < all[i - 1].right - 0.5) : false,
            page: document.documentElement.scrollWidth > innerWidth + 1,
            countCut: (() => { const count = line?.querySelector('[data-testid="progress-count"]'); if (!count) return false; const text = document.createRange(); text.selectNodeContents(count); return text.getBoundingClientRect().width > count.getBoundingClientRect().width + 0.02; })(),
            lists: document.querySelectorAll('[data-testid="running-steps-box"]').length,
            offers: [...(line?.querySelectorAll("button") ?? [])].filter((button) => button.textContent.trim() === "Continue").map((button) => {
              const box = button.getBoundingClientRect();
              return box.width > 0 && box.left >= row.getBoundingClientRect().right && box.right <= line.getBoundingClientRect().right;
            }),
          };
        });
        const checks = {
          "no page errors": errors.length === 0,
          "says what is known": expected instanceof RegExp ? expected.test(seen.text ?? "") : seen.text === expected,
          "takes one line, or no room": expected ? seen.height > 0 && seen.height <= 36 : seen.height === 0,
          "stays inside its column, over the message box": !seen.cut && !seen.over && !seen.page && !seen.overlap,
          "keeps the count whole: what comes next gives way first": !seen.countCut,
          "shows the running steps in one place": seen.lists === 0,
          "offers Continue beside the line only where the agent ended with steps open": state === "open" ? seen.offers.length === 1 && seen.offers[0] : seen.offers.length === 0,
        };
        if (expected && state !== "facts") {
          await line.locator("button[aria-expanded]").click();
          const steps = page.getByTestId("progress-steps");
          await steps.waitFor();
          checks["unfolds to every step"] = await steps.locator("li").count() === (state === "run" ? 4 : 7);
          if (state === "working" || state === "run") await picture(`${state}-unfolded`);
        }
        failed += report(`progress-line (${state}, ${size}, ${mode})`, checks, seen);
        await page.close();
      }
    }
  }
} finally {
  await browser.close();
  server.close();
}
process.exit(failed ? 1 : 0);
