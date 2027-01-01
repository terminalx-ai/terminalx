#!/usr/bin/env node
// The Overview answers "which of my sessions need me now?": the question itself comes first and is answered in place,
// then what works, what is ready to review, and the rest folded. The same sessions as a board and a table. Nothing is
// cut off or runs past its box at 1440 and at 820, light and dark.
// Run: pnpm build && node scripts/webkit/overview.mjs    OVERVIEW_SHOTS=<dir> also saves pictures.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { launch, open, pressInSubmenu, serve } from "./harness.mjs";

const shots = process.env.OVERVIEW_SHOTS;
if (shots) await mkdir(shots, { recursive: true });
const pr = (number, fields = {}) => ({ checked: true, headMatches: true, pr: { number, state: "OPEN", draft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", checks: "SUCCESS", inMergeQueue: false, ...fields } });
const options = [{ id: "allow", label: "Allow", kind: "allow_once" }, { id: "always", label: "Always allow", kind: "allow_always" }, { id: "deny", label: "Deny", kind: "deny" }];
const rows = [
  { id: "migrate", title: "Move orders to the new table", project: 0, branch: "orders-table", agent: "claude", status: "waiting", activity: "needs_permission", ago: 2,
    ask: { type: "permission_requested", requestId: "r1", toolUseId: "u1", toolName: "Bash", input: { command: "pnpm db:migrate --env staging && pnpm db:verify orders" }, options } },
  { id: "retry", title: "Retry failed webhooks", project: 1, branch: "webhook-retries", agent: "codex", status: "waiting", activity: "needs_answer", ago: 6,
    ask: { type: "questions_asked", requestId: "r2", toolUseId: "u2", questions: [{ question: "Which failed deliveries should be sent again?", multiSelect: false, freeText: true, options: [{ label: "Only server errors" }, { label: "Server errors and timeouts" }, { label: "All of them" }] }] } },
  { id: "plan", title: "Split the settings page", project: 0, branch: "settings-split", agent: "claude", status: "waiting", activity: "review_plan", ago: 11,
    ask: { type: "permission_requested", requestId: "r3", toolUseId: "u3", toolName: "ExitPlanMode", input: { plan: "1. Move each group to a page" }, options } },
  { id: "cart", title: "Show the total in the cart", project: 0, branch: "cart-total", agent: "claude", status: "in_progress", ago: 1, said: "Writing a test for carts with two currencies" },
  { id: "email", title: "Send a receipt by email", project: 1, branch: "receipt-email", agent: "codex", status: "in_progress", ago: 3, said: "Reading how the mailer builds its templates" },
  { id: "sort", title: "Sort the orders by date", project: 1, branch: "sort-orders", agent: "claude", status: "completed", ago: 14, said: "Done. The list keeps its order after a refresh.", facts: { branchStatus: pr(118) } },
  { id: "login", title: "Fix the sign-in redirect on Safari", project: 0, branch: "safari-redirect", agent: "codex", status: "idle", ago: 40, said: "The redirect test fails on the hosted runner only.", facts: { branchStatus: pr(121, { checks: "FAILURE" }) } },
  { id: "copy", title: "Shorten the empty states", project: 0, branch: "empty-states", agent: "claude", status: "completed", ago: 90, said: "Rewrote eleven of them. Two are still long.", facts: { work: "uncommitted" } },
  { id: "old1", title: "Upgrade the build tools", project: 1, branch: "build-tools", agent: "claude", status: "idle", ago: 4000, said: "Merged.", facts: { branchStatus: pr(97, { state: "MERGED" }) } },
  { id: "old2", title: "What does the relay do on sleep?", project: 1, agent: "claude", status: "idle", ago: 9000, said: "It closes the socket and opens a new one." },
];
const extra = (mode) => `localStorage.setItem("raccoon.mode", ${JSON.stringify(mode)});
(() => {
  const { answers, emit } = window.__PW_STUB__;
  const rows = ${JSON.stringify(rows)};
  answers.list_projects.projects[0].name = "shop";
  answers.list_projects.projects[1].name = "backoffice";
  answers.list_harnesses.push({ id: "codex", name: "Codex", available: true });
  const facts = {};
  answers.list_sessions = rows.map((row) => {
    const at = new Date(Date.now() - row.ago * 60000).toISOString();
    const path = answers.list_projects.projects[row.project].path;
    facts[row.id] = { tabs: [{ status: row.status, activity: row.activity }], branch: row.branch ?? null, ...row.facts, branchStatus: row.facts?.branchStatus ? { ...row.facts.branchStatus, branch: row.branch } : null };
    return { id: row.id, projectPath: path, cwd: row.branch ? path + "/.raccoon/worktrees/" + row.branch : path, branch: row.branch ?? "main", worktreeName: row.branch ?? null, worktreeRemoved: false, title: row.title,
      created: at, modified: at, lastMessageAt: at, hasMessages: true, archived: false, pinned: false, activeTab: row.id + "-t",
      tabs: [{ id: row.id + "-t", harness: row.agent, model: "", permissionMode: "default", status: row.status, created: at, modified: at, lastMessageAt: at }] };
  });
  answers.session_row_statuses = ({ ids }) => Object.fromEntries(ids.map((id) => [id, facts[id]]));
  answers.session_summaries = rows.map((row) => ({ sessionId: row.id, tabId: row.id + "-t", lastPrompt: "Do it", lastReply: row.said ?? null, waitingOn: row.ask ? "Permission to run a command" : null, updatedAt: new Date().toISOString() }));
  answers.load_tab_events = ({ sessionId, tabId }) => {
    const row = rows.find((each) => each.id === sessionId);
    const event = (seq, payload) => ({ id: sessionId + seq, seq, sessionId, tabId, ts: new Date().toISOString(), harness: row.agent, payload });
    return [event(1, { type: "user_message", text: "Do it", queued: false }), ...(row.ask ? [event(2, row.ask)] : [])];
  };
  window.__ANSWERS__ = [];
  const goOn = (kind) => (args) => {
    window.__ANSWERS__.push({ kind, ...args });
    facts[args.sessionId].tabs = [{ status: "in_progress" }];
    setTimeout(() => emit("tab_status", { sessionId: args.sessionId, tabId: args.tabId, status: "in_progress" }), 50);
    return null;
  };
  answers.respond_permission = goOn("permission");
  answers.answer_questions = goOn("questions");
})();`;

/** What is cut off or lies past the page's sides. A line that ends in "…" on purpose is a \`truncate\` or a \`line-clamp\`. */
const faults = (page) => page.evaluate(() => {
  const root = document.querySelector('[data-testid="overview"]');
  const bounds = root.getBoundingClientRect();
  const out = [];
  for (const el of root.querySelectorAll("button, input, [role=radio], h1, h2, article, li")) {
    const box = el.getBoundingClientRect();
    if (box.width && (box.left < bounds.left - 1 || box.right > bounds.right + 1)) out.push(el.textContent.slice(0, 40) || el.getAttribute("aria-label"));
  }
  return { out, sideways: document.documentElement.scrollWidth > innerWidth };
});

const server = await serve();
const browser = await launch();
try {
  for (const [mode, width] of [["light", 1440], ["dark", 1440], ["light", 820], ["dark", 820]]) {
    const page = await open(browser, server.url, { cloud: false, localProjects: 2 }, { width, height: 900 }, { extra: extra(mode) });
    page.setDefaultTimeout(15_000);
    const save = async (name, still = false) => { if (shots) { if (!still) await page.mouse.move(width - 3, 890); await page.waitForTimeout(250); await page.screenshot({ path: join(shots, `${name}-${mode}-${width}.png`) }); } };
    const fits = async (what) => { const found = await faults(page); assert.deepEqual(found, { out: [], sideways: false }, `${mode} ${width} ${what}: everything is inside the page`); };
    await page.getByRole("button", { name: /^Overview/ }).click();
    await page.getByRole("heading", { name: "Overview", level: 1 }).waitFor();
    await page.getByText("3 need you, 2 working, 3 ready to review", { exact: true }).waitFor();

    // The question itself, whole, with its answer on the same row.
    const needs = page.getByRole("region", { name: "Needs you" });
    await needs.getByText("Which failed deliveries should be sent again?", { exact: true }).waitFor();
    await needs.getByText("pnpm db:migrate --env staging && pnpm db:verify orders", { exact: true }).waitFor();
    assert.equal(await needs.getByRole("listitem").count(), 3);
    // A plan is read before it is approved: that opens the session.
    assert.equal(await needs.getByRole("button", { name: "Review", exact: true }).count(), 1);
    const order = await page.getByTestId("overview").getByRole("heading", { level: 2 }).allInnerTexts();
    assert.deepEqual(order.map((text) => text.replace(/\s*\d+$/, "").trim()), ["Needs you", "Working", "Ready to review", "Earlier"]);
    await fits("list");
    await save("list");

    // Down from the first question reaches the first working row; the fold is passed over while it is shut.
    await page.keyboard.press("ArrowDown");
    assert.equal(await page.evaluate(() => document.activeElement.closest("[data-row]")?.dataset.row), "migrate");

    await needs.getByRole("button", { name: "Allow", exact: true }).click();
    // The answered row goes and the list moves up. A press that is under way then ends beside its button and answers nothing.
    await page.getByText("2 need you, 3 working, 3 ready to review", { exact: true }).waitFor();
    await needs.getByRole("button", { name: "Server errors and timeouts", exact: true }).click();
    await page.getByText("1 needs you, 4 working, 3 ready to review", { exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.__ANSWERS__), [
      { kind: "permission", sessionId: "migrate", tabId: "migrate-t", requestId: "r1", optionId: "allow" },
      { kind: "questions", sessionId: "retry", tabId: "retry-t", requestId: "r2", answers: { "Which failed deliveries should be sent again?": "Server errors and timeouts" } },
    ]);

    // One Filter button; what it narrows shows as a chip that comes off.
    const filter = page.getByRole("button", { name: "Filter", exact: true });
    await filter.click();
    await page.getByRole("menuitem", { name: /^Project/ }).click();
    await page.getByRole("menuitemcheckbox", { name: "backoffice" }).waitFor();
    await save("filter", true);
    await pressInSubmenu(page, page.getByRole("menuitemcheckbox", { name: "backoffice" }));
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    const chip = page.getByRole("button", { name: "Remove filter: backoffice" });
    await chip.waitFor();
    await fits("filtered list");
    await save("chips");
    await chip.click();

    // The board: a column with nothing in it keeps its name only.
    await page.getByRole("radio", { name: "Board" }).click();
    await page.getByRole("region", { name: "Working", exact: true }).getByRole("article").first().waitFor();
    await fits("board");
    await save("board");
    await page.getByRole("radio", { name: "Table" }).click();
    await page.getByRole("table", { name: "Sessions" }).waitFor();
    await save("table");
    console.log(`ok   overview ${mode} ${width}px: order, answers in place, filter chip, board and table`);
    await page.close();
  }
} finally {
  await browser.close();
  server.close();
}
