#!/usr/bin/env node
// Home is the front desk: how things stand in one sentence, everything that waits for the person in one queue with its
// answers in place, the finished work with what proves it, one line for what goes on, and the message box at the
// bottom, which nothing above it moves.
//
// Checked at 1440, 900 and the narrowest window, light and dark:
// - a chat here, one on a paired machine, a run's plan and a bot's question are one queue, what holds up most first;
//   the machine's row shows the command itself, and Allow goes to the machine as one `session.decide`;
// - an answer is sent once, the row says so and keeps its place, and the next press lands on nothing else;
// - an answer that failed and one that came too late say so on the row;
// - a pull request with checks and a proof of its newest commit can be merged with the panel's own question, and one
//   whose proof is of an older commit says that;
// - the message box stays where it is, with what is typed in it and the focus, while the queue arrives;
// - nothing waiting is a greeting and one line; a machine that is away is named, and then nobody is told they are clear;
// - of fifteen things three are whole, five are a line without an answer, and the rest wait behind "Show 7 more";
// - an answer never scrolls the page under the pointer, and the focus is never lost: not by "Show more", not by a merge
//   question that is closed, not by a merge; the arrow keys go from an empty message box to the queue and back;
// - the lowest window shows one whole row with its buttons;
// - nothing is cut off or runs past its box.
//
// Run: pnpm build && node scripts/webkit/front-desk.mjs    FRONT_DESK_SHOTS=<dir> also saves pictures.
import assert from "node:assert/strict";
import { mkdir, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { launch, open, serve } from "./harness.mjs";

const shots = process.env.FRONT_DESK_SHOTS;
if (shots) await mkdir(shots, { recursive: true });

/** The narrowest the app's window goes (`minWidth` and `minHeight` in tauri.conf.json). */
const NARROW = 760;
const HEAD = "def56789aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

/** Runs in the page before the app: what this computer, a paired machine, a run, a bot and GitHub say. */
function setup({ scene, mode, head }) {
  localStorage.setItem("raccoon.mode", mode);
  const { answers, emit } = window.__PW_STUB__;
  const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
  const calm = ["calm", "calm-away", "loading"].includes(scene);
  const options = [{ id: "allow", label: "Allow", kind: "allow_once" }, { id: "always", label: "Always allow", kind: "allow_always" }, { id: "deny", label: "Deny", kind: "deny" }];
  answers.experimental_settings = { nativeCodex: false, bots: !calm, orchestratorRuns: !calm };
  answers.list_projects.projects[0].name = "storefront";
  answers.list_projects.projects[1].name = "api-server";
  answers.list_harnesses.push({ id: "codex", name: "Codex", available: true });

  const pr = (branch, number, extra = {}) => ({ branch, checked: true, headMatches: true, pr: { number, state: "OPEN", draft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", checks: "SUCCESS", inMergeQueue: false, ...extra } });
  const rows = [
    ...(calm || scene === "away" ? [] : [
      { id: "cart", title: "Cart focus trap", project: 0, branch: "cart-focus", agent: "codex", status: "waiting", activity: "needs_answer", ago: 4,
        ask: { type: "questions_asked", requestId: "r-cart", toolUseId: "u1", questions: [{ question: "Should Escape close the whole cart, or only the coupon box when that is open?", multiSelect: false, freeText: true, options: [{ label: "Only the coupon box" }, { label: "The whole cart" }] }] } },
      { id: "migrate", title: "Move orders to the new table", project: 1, branch: "orders-table", agent: "claude", status: "waiting", activity: "needs_permission", ago: 2,
        ask: { type: "permission_requested", requestId: "r-migrate", toolUseId: "u2", toolName: "Bash", input: { command: "pnpm db:migrate --env staging && pnpm db:verify orders" }, options } },
      { id: "lead", title: "Typed settings", project: 1, branch: "typed-settings", agent: "claude", status: "idle", ago: 12, said: "The plan is ready." },
    ]),
    { id: "busy1", title: "Rate limiting", project: 1, branch: "rate-limits", agent: "claude", status: "in_progress", ago: 1 },
    { id: "busy2", title: "Faster search", project: 0, branch: "search", agent: "codex", status: "in_progress", ago: 3 },
    { id: "busy3", title: "Receipts by email", project: 0, branch: "receipts", agent: "claude", status: "in_progress", ago: 6 },
    ...(calm ? [] : [
      { id: "coupon", title: "Coupon codes at checkout", project: 0, branch: "coupons", agent: "claude", status: "completed", ago: 14, said: "Coupons work at checkout, one for each order. I tried it with an expired one too.", facts: { branchStatus: pr("coupons", 118) } },
      { id: "flaky", title: "Flaky orders test", project: 1, branch: "flaky-orders", agent: "codex", status: "completed", ago: 40, said: "It waited for a clock. It passed 50 times in a row.", facts: { branchStatus: pr("flaky-orders", 121) } },
      { id: "copy", title: "Shorten the empty states", project: 0, branch: "empty-states", agent: "claude", status: "completed", ago: 90, said: "Rewrote eleven of them. Two are still long.", facts: { work: "uncommitted" } },
    ]),
  ];
  if (scene === "fifteen") for (let index = 0; index < 10; index++) rows.push({ id: `more${index}`, title: ["Tidy the importer", "Dark mode for mail", "Upgrade the linter", "Retry failed webhooks", "Split the settings page"][index % 5], project: index % 2, branch: `more-${index}`, agent: index % 2 ? "codex" : "claude", status: "waiting", activity: "needs_permission", ago: 1,
    ask: { type: "permission_requested", requestId: `r-more${index}`, toolUseId: `m${index}`, toolName: "Bash", input: { command: `pnpm test --filter part-${index}` }, options } });
  const facts = {};
  const paths = answers.list_projects.projects.map((project) => project.path);
  const sessions = rows.map((row) => {
    const at = ago(row.ago);
    const path = paths[row.project];
    facts[row.id] = { tabs: [{ status: row.status, activity: row.activity }], branch: row.branch, ...row.facts };
    return { id: row.id, projectPath: path, cwd: `${path}/.raccoon/worktrees/${row.branch}`, branch: row.branch, worktreeName: row.branch, worktreeRemoved: false, title: row.title,
      created: ago(row.ago + 60), modified: at, lastMessageAt: at, hasMessages: true, archived: false, pinned: false, activeTab: `${row.id}-t`,
      tabs: [{ id: `${row.id}-t`, harness: row.agent, model: "", permissionMode: "default", status: row.status, created: ago(row.ago + 60), modified: at, lastMessageAt: at }] };
  });
  // Slow, so that typing begins before the queue is there.
  answers.list_sessions = scene === "loading" ? () => new Promise(() => {}) : scene === "slow" ? () => new Promise((resolve) => { window.__LET__ = () => resolve(sessions); }) : sessions;
  answers.session_row_statuses = ({ ids }) => Object.fromEntries(ids.map((id) => [id, facts[id]]));
  answers.session_summaries = ({ sessionIds, ids } = {}) => rows.filter((row) => (sessionIds ?? ids ?? []).includes(row.id)).map((row) => ({ sessionId: row.id, tabId: `${row.id}-t`, lastPrompt: "Do it", lastReply: row.said ?? null, waitingOn: null, updatedAt: ago(0) }));
  window.__READS__ = [];
  answers.load_tab_events = ({ sessionId, tabId }) => {
    window.__READS__.push(sessionId);
    const row = rows.find((each) => each.id === sessionId);
    const event = (seq, payload) => ({ id: sessionId + seq, seq, sessionId, tabId, ts: ago(1), harness: row.agent, payload });
    return [event(1, { type: "user_message", text: "Do it", queued: false }), ...(row.ask ? [event(2, row.ask)] : [])];
  };
  window.__ANSWERS__ = [];
  const goOn = (kind) => (args) => {
    window.__ANSWERS__.push({ kind, sessionId: args.sessionId, requestId: args.requestId, answer: args.optionId ?? args.answers });
    if (scene === "failed") throw new Error("The runtime did not answer in time");
    if (scene === "late") throw new Error("That request is no longer open");
    facts[args.sessionId].tabs = [{ status: "in_progress" }];
    setTimeout(() => emit("tab_status", { sessionId: args.sessionId, tabId: args.tabId, status: "in_progress" }), 120);
    return null;
  };
  answers.respond_permission = goOn("permission");
  answers.answer_questions = goOn("question");

  // Two pull requests: one proved at its newest commit, one whose proof is of the commit before.
  const pulls = { coupons: { number: 118, title: "Coupon codes at checkout", additions: 84, deletions: 12 }, "flaky-orders": { number: 121, title: "Wait for the order, not the clock", additions: 9, deletions: 31 } };
  const pull = (branch) => ({ ...pulls[branch], url: `https://github.com/acme/shop/pull/${pulls[branch].number}`, state: "OPEN", isDraft: false, base: "main", head: branch, headSha: head, mergeable: "MERGEABLE", mergeState: "CLEAN", reviewDecision: null, body: "", author: "octo",
    checks: ["build", "test", "lint"].map((name) => ({ name, state: "success" })), requiredChecks: ["test"], mergeMethods: { merge: true, squash: true, rebase: false, default: "SQUASH" } });
  // No other computer is paired, unless a scene says so below.
  answers.machines_list = [];
  answers.machines_connections = () => [];
  answers.gh_available = true;
  answers.pr_list = ({ branch }) => (pulls[branch] ? [pull(branch)] : []);
  answers.pr_associations = ({ sessionKey }) => {
    const row = rows.find((each) => each.id === sessionKey);
    return row && pulls[row.branch] ? [{ url: pull(row.branch).url, number: pulls[row.branch].number, head: row.branch, scope: { kind: "local", cwd: sessions.find((each) => each.id === row.id).cwd } }] : [];
  };
  answers.pr_stack = null;
  window.__MERGES__ = [];
  answers.pr_merge = (args) => { window.__MERGES__.push(args); return null; };
  const proof = (number, sha) => ({ runId: `v${number}`, repoSlug: "acme/shop", prNumber: number, branch: "x", headSha: sha, targetRuntime: "localHost", state: "passed", createdAt: ago(20), updatedAt: ago(18), totalSteps: 5, passedSteps: 5, failedSteps: 0 });
  answers.verify_pr_list_runs = ({ prNumber }) => [proof(prNumber, prNumber === 118 ? head : "abc1234aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")];
  answers.verify_pr_status = ({ runId }) => ({ runId, steps: [], walkthrough: { mode: "video", videoPath: "/tmp/walk.webm", frames: [], artifactDir: "/tmp" } });
  answers.verify_pr_suggest_plan = { workspaceDir: "/x", targetRuntime: "localHost", detectedEcosystems: ["node"], checklist: [{ id: "test", label: "Run the tests", type: "shellCommand", command: "pnpm", args: ["test"] }], warnings: [] };

  if (!calm) {
    const piece = (id, dependsOn = []) => ({ id, title: `Piece ${id}`, owns: [], dependsOn, kind: "scoped-code", agent: "claude", model: "sonnet", readsUntrusted: false, attempts: 0, tries: [], doneChecks: [], state: "queued", brief: { goal: id, why: "", scope: "", outOfScope: "", known: [], readFirst: [], limits: [] } });
    const run = { id: "run-1", lead: { sessionId: "lead" }, projectPath: paths[1], goal: "Move every settings read to the typed store", state: "awaitingApproval", budget: { dollars: 8 }, workerMode: "default", created: ago(12), modified: ago(9),
      estimate: { low: 2, high: 5 }, unestimated: 0, ready: [], waiting: [], limits: { workers: 4, dollars: 8, points: "none", ceiling: 90 }, pieces: [piece("map"), piece("store", ["map"]), piece("cli", ["store"]), piece("docs", ["cli"])] };
    answers.orchestration_runs = scene === "away" ? [] : [run];
    answers.orchestration_run_for_session = ({ sessionId }) => (sessionId === "lead" && scene !== "away" ? run : null);
    const bot = { id: "b1", slug: "ada", name: "Ada", roleTitle: "Billing", roleTemplateId: "cto", harness: "claude", model: "", access: "full", runsOn: "thisMac", reportsTo: "owner", worksIn: ["personal"], created: ago(9999), modified: ago(10) };
    answers.bot_list = { revision: 1, bots: [bot], unreadable: 0 };
    const item = { number: 4, title: "November invoices", state: "needsYou", askedBy: "owner", addedBy: "owner", created: ago(60), modified: ago(20), spentUsd: 0, question: { id: "q4", text: "Two customers have no tax number. Send their invoices anyway?", answers: ["Send them", "Hold those two"], recommended: 1, asked: ago(20) } };
    answers.bots_needs_you = scene === "away" ? { entries: [], counts: [] } : { entries: [{ kind: "item", botId: "b1", at: ago(20), item }], counts: [{ botId: "b1", needsYou: 1, inProgress: 0 }] };
    answers.bot_item_answer = (args) => { window.__ANSWERS__.push({ kind: "bot", number: args.number, answer: args.answer }); answers.bots_needs_you = { entries: [], counts: [] }; return { item: { ...item, state: "inProgress", question: undefined } }; };

    // build-01, a paired machine: its session list, and the log of the tab that waits, over a stubbed connection.
    answers["plugin:app|version"] = "0.2.33";
    answers.machines_list = [{ machineId: "m-build", name: "build-01", os: { family: "linux", version: null }, version: "0.2.33", publicKeyB64: "a2V5", directEndpoints: ["ws://192.168.1.20:6768/machine/1"], route: "relayAndNearby", pairedAt: Date.now() - 1e9, lastSeenAt: Date.now(), lastRoute: null, relay: null }];
    const away = scene === "away";
    const view = away ? { state: "offline", lastSeenAt: Date.now() - 3.6e6, retryInMs: 60_000 } : { state: "direct", route: { kind: "tailscale", endpoint: "ws://100.64.0.7:6768/machine/1" }, since: Date.now(), rttMs: 9 };
    answers.machines_connections = () => [{ machineId: "m-build", state: view }];
    const project = { projectId: "p-relay", name: "relay", path: "/srv/relay", kind: "git", defaultBranch: "main", archived: false };
    const tab = { id: "t-bisect", harness: "claude", title: "Bisect", status: "waiting", created: ago(90), lastMessageAt: ago(11) };
    const session = { id: "s-bisect", projectId: "p-relay", projectPath: project.path, cwd: project.path, title: "Bisect the relay test", branch: "main", created: ago(90), modified: ago(11), lastMessageAt: ago(11), hasMessages: true, archived: false, pinned: false, tabs: [tab], activeTab: tab.id };
    const ask = { requestId: "r-bisect", toolUseId: "u9", toolName: "Bash", input: { command: "git bisect run pnpm e2e:relay" }, cwd: "/srv/relay", options };
    const log = [{ type: "user_message", text: "Find the commit that broke it", queued: false }, { type: "turn_started" }, { type: "permission_requested", ...ask }].map((payload, index) => ({ id: `e${index}`, seq: index + 1, sessionId: session.id, tabId: tab.id, harness: "claude", ts: ago(11), payload }));
    const tabs = () => [{ sessionId: session.id, tabId: tab.id, title: tab.title, harness: "claude", model: "", effort: null, permissionMode: "default", status: tab.status, process: "running", pendingPermissions: tab.status === "waiting" ? [ask] : [], followUps: [], lastSeq: log.length, created: tab.created, lastMessageAt: session.lastMessageAt, sessionCreated: session.created, sessionLastMessageAt: session.lastMessageAt, sessionHasMessages: true }];
    window.__FRAMES__ = [];
    const deliver = (message) => setTimeout(() => emit("cloud_remote_event", { kind: "message", connectionId: "conn", message }), 0);
    const reply = (id, result) => deliver({ id, ok: true, result });
    if (!away) answers.machine_remote_attach = () => {
      setTimeout(() => emit("cloud_remote_event", { kind: "state", connectionId: "conn", state: { state: "connected", runtimeGeneration: 1, runtimeEpoch: "e1", runtimeVersion: "0.2.33", authority: "manage", link: 1, capabilities: ["fs/1", "git/1", "session/1", "session/2", "session/3", "machine/1", "machine/2", "agent-commands/1", "agents/1", "automations/1"] } }), 0);
      return "conn";
    };
    answers.cloud_remote_send = ({ frame }) => {
      window.__FRAMES__.push({ method: frame.method, params: frame.params });
      switch (frame.method) {
        case "machine.projects": reply(frame.id, { projects: [project] }); break;
        case "session.list": reply(frame.id, { sessions: [session] }); break;
        case "session.tabs": reply(frame.id, { tabs: tabs() }); break;
        case "automations.list": reply(frame.id, { automations: [], issueStates: [], autopilot: {} }); break;
        case "session.subscribe": reply(frame.id, { subscriptionId: "sub-1", events: log.map((event) => ({ cursor: `1:${event.seq}`, event })), cursor: `1:${log.length}` }); break;
        case "session.decide": {
          reply(frame.id, { accepted: true });
          tab.status = "in_progress";
          const event = { id: "e9", seq: 9, sessionId: session.id, tabId: tab.id, harness: "claude", ts: ago(0), payload: { type: "permission_decided", requestId: "r-bisect", optionId: frame.params.optionId, label: "Allow" } };
          deliver({ event: "session.event", params: { subscriptionId: "sub-1", cursor: "1:9", event } });
          deliver({ event: "session.tabs", params: { tabs: tabs() } });
          deliver({ event: "session.sessions", params: { sessions: [session] } });
          break;
        }
        default: deliver({ id: frame.id, ok: false, error: { code: "method_not_found", message: "method_not_found" } });
      }
      return true;
    };
    answers.cloud_remote_detach = null;
    answers.machines_reconnect = null;
  }
  if (scene === "calm-away") {
    answers["plugin:app|version"] = "0.2.33";
    answers.machines_list = [{ machineId: "m-build", name: "build-01", os: { family: "linux", version: null }, version: "0.2.33", publicKeyB64: "a2V5", directEndpoints: [], route: "relayAndNearby", pairedAt: Date.now() - 1e9, lastSeenAt: Date.now() - 3.6e6, lastRoute: null, relay: null }];
    answers.machines_connections = () => [{ machineId: "m-build", state: { state: "offline", lastSeenAt: Date.now() - 3.6e6, retryInMs: 60_000 } }];
  }
}

/** What is cut off or lies past the page's sides. A line that ends in "…" on purpose is a \`truncate\` or a \`line-clamp\`. */
const faults = (page) => page.evaluate(() => {
  const root = document.querySelector('[data-testid="start-screen"]');
  const bounds = root.getBoundingClientRect();
  const out = [];
  for (const el of root.querySelectorAll("button, h1, h2, li, code, textarea, p")) {
    const box = el.getBoundingClientRect();
    if (box.width && (box.left < bounds.left - 1 || box.right > bounds.right + 1)) out.push((el.textContent || el.getAttribute("aria-label") || "").slice(0, 40));
  }
  return { out, sideways: document.documentElement.scrollWidth > innerWidth };
});
const boxTop = (page) => page.locator("[data-composer-box]").evaluate((element) => Math.round(element.getBoundingClientRect().top));

// If a row is folded into the entry bundle its chunk disappears. Guard both
// that case and an otherwise lazy chunk pulled forward by a preload.
const entry = await readFile(new URL("../../dist/index.html", import.meta.url), "utf8");
const assets = await readdir(new URL("../../dist/assets/", import.meta.url));
for (const row of ["DeskRow", "ReadyRow"]) {
  assert(assets.some((file) => file.startsWith(`${row}-`) && file.endsWith(".js")), `${row} needs its own chunk`);
  assert.doesNotMatch(entry, new RegExp(`/assets/${row}-`), `${row} must load after first paint`);
}

const server = await serve();
const browser = await launch();
let at;
try {
  for (const [mode, width] of [["light", 1440], ["dark", 1440], ["light", 900], ["dark", 900], ["light", NARROW], ["dark", NARROW]]) {
    const height = width === 1440 ? 960 : width === 900 ? 800 : 520;
    const visit = async (scene, name = scene) => {
      const page = await open(browser, server.url, { cloud: false, localProjects: 2 }, { width, height }, { extra: `(${setup})(${JSON.stringify({ scene, mode, head: HEAD })});` });
      page.setDefaultTimeout(15_000);
      at = page;
      const fits = async (what) => assert.deepEqual(await faults(page), { out: [], sideways: false }, `${mode} ${width} ${what}: everything is inside the page`);
      const save = async (as = name) => { if (shots) { await page.waitForTimeout(300); await page.screenshot({ path: join(shots, `${as}-${mode}-${width}.png`) }); } };
      const desk = page.getByTestId("front-desk");
      await page.getByRole("button", { name: /^Home/ }).first().click();
      await desk.waitFor();
      return { page, desk, fits, save };
    };

    // ---- several waiting, from different places ----
    {
      const { page, desk, fits, save } = await visit("waiting");
      const needs = desk.getByRole("region", { name: "Needs you" });
      await needs.getByText("git bisect run pnpm e2e:relay", { exact: true }).waitFor();
      await needs.getByText("Should Escape close the whole cart, or only the coupon box when that is open?", { exact: true }).waitFor();
      await desk.getByRole("heading", { level: 1, name: "Five answers needed from you" }).waitFor();
      const order = () => needs.locator("li").evaluateAll((items) => items.map((item) => item.dataset.deskRow));
      assert.deepEqual(await order(), ["run:run-1", "bot:b1#4:q4", "machine:m-build:p-relay:s-bisect", "cart", "migrate"], "what holds up most first, then the longest wait");
      const ready = desk.getByRole("region", { name: "Ready to review" });
      await ready.waitFor();
      // GitHub is asked about finished work once it is scrolled to, or nearly.
      await desk.evaluate((element) => { element.scrollTop = element.scrollHeight; });
      await ready.getByText("Proved at def5678: 5 of 5 steps passed, with a recording").waitFor();
      await ready.getByText("Proof is out of date", { exact: true }).waitFor();
      await desk.evaluate((element) => { element.scrollTop = 0; });
      await desk.getByRole("button", { name: /^3 working/ }).waitFor();
      // Only what waits is read: no conversation of the others.
      assert.deepEqual([...new Set(await page.evaluate(() => window.__READS__))].sort(), ["cart", "migrate"]);
      await fits("waiting");
      await save();
      await desk.evaluate((element) => { element.scrollTop = element.scrollHeight; });
      await save("ready");
      await desk.evaluate((element) => { element.scrollTop = 0; });

      // With the keyboard: down to the machine's row, on to Allow, and the focus goes to the next thing.
      await page.waitForTimeout(600);
      await needs.getByRole("button", { name: /^Typed settings:/ }).focus();
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("ArrowDown");
      assert.match(await page.evaluate(() => document.activeElement.getAttribute("aria-label")), /^Bisect the relay test: Run a command in \/srv\/relay\?/);
      await needs.getByRole("group", { name: "Permission for Bisect the relay test" }).getByRole("button", { name: "Allow", exact: true }).focus();
      await page.keyboard.press("Enter");
      await needs.getByText("Sent: Allow").waitFor();
      await save("sent");
      assert.match(await page.evaluate(() => document.activeElement.getAttribute("aria-label")), /^Cart focus trap:/, "the focus is on the next row");
      const decided = await page.evaluate(() => window.__FRAMES__.filter((frame) => frame.method === "session.decide").map((frame) => frame.params));
      assert.deepEqual(decided.map(({ requestId, optionId }) => ({ requestId, optionId })), [{ requestId: "r-bisect", optionId: "allow" }]);
      await desk.getByRole("heading", { level: 1, name: "Four answers needed from you" }).waitFor();

      // With the pointer, which stays: the row says that it was sent, and the one below does not come up under it.
      const choice = needs.getByRole("button", { name: "Only the coupon box", exact: true });
      await choice.scrollIntoViewIfNeeded();
      await page.waitForTimeout(2_200);
      const place = await choice.boundingBox();
      const scrolled = await desk.evaluate((element) => element.scrollTop);
      await page.mouse.move(place.x + 5, place.y + 5);
      await page.waitForTimeout(600);
      await page.mouse.down(); await page.mouse.up();
      await needs.getByText("Sent: Only the coupon box").waitFor();
      await page.mouse.down(); await page.mouse.up();
      await page.waitForTimeout(2_000);
      assert.equal(await desk.evaluate((element) => element.scrollTop), scrolled, "an answer does not scroll the page under the pointer");
      assert.deepEqual(await page.evaluate(() => window.__ANSWERS__), [{ kind: "question", sessionId: "cart", requestId: "r-cart", answer: { "Should Escape close the whole cart, or only the coupon box when that is open?": "Only the coupon box" } }], "one answer, to one request");
      assert.equal(await needs.locator('li[data-desk-row="cart"]').count(), 1, "it keeps its place while the pointer is over the queue");
      await page.mouse.move(2, 2);
      await needs.locator('li[data-desk-row="cart"]').waitFor({ state: "detached" });
      await page.close();
    }

    // ---- a merge, with the question the pull request panel asks ----
    {
      const { page, desk, fits, save } = await visit("waiting", "merge");
      const row = desk.locator('li[data-ready-row="coupon"]');
      const merge = row.getByRole("button", { name: "Merge Coupon codes at checkout" });
      await merge.waitFor();
      await merge.click();
      const dialog = page.getByTestId("merge-dialog");
      await dialog.getByText("Merge #118 into main?").waitFor();
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "detached" });
      assert.equal(await merge.evaluate((element) => element === document.activeElement), true, "Escape leads back to Merge");
      await merge.click();
      await dialog.getByText("Merge #118 into main?").waitFor();
      await save("merge-question");
      assert.deepEqual(await page.evaluate(() => window.__MERGES__), [], "nothing is merged before the question is answered");
      await dialog.getByRole("button", { name: "Squash and merge" }).click();
      await row.getByText("Merged #118").waitFor();
      // The question closes first, and gives the focus back.
      await page.waitForFunction(() => document.activeElement.closest("[data-ready-row]")?.dataset.readyRow === "flaky", null, { timeout: 3_000 });
      await save("merged");
      const merged = await page.evaluate(() => window.__MERGES__);
      assert.equal(merged.length, 1);
      assert.deepEqual([merged[0].method, merged[0].headSha], ["squash", HEAD], "what was shown is what is merged");
      // A proof of an older commit: proving again opens the same card as the pull request's.
      await desk.getByRole("button", { name: "Prove again: Flaky orders test" }).click();
      await page.getByRole("region", { name: "Verify pull request #121" }).or(page.locator('[aria-label="Verify pull request #121"]')).first().waitFor();
      await fits("prove it");
      await page.getByText("Runs in a fresh copy of the pull request on this computer").first().scrollIntoViewIfNeeded().catch(() => {});
      await save("prove-it");
      await page.close();
    }

    // ---- more than fits ----
    {
      const { page, desk, fits, save } = await visit("fifteen");
      const needs = desk.getByRole("region", { name: "Needs you" });
      await needs.getByRole("button", { name: "Show 7 more" }).waitFor();
      const folded = () => needs.locator("li").evaluateAll((items) => items.map((item) => item.hasAttribute("data-folded")));
      assert.deepEqual(await folded(), [false, false, false, true, true, true, true, true]);
      assert.equal(await needs.locator("li[data-folded] button").count(), 5, "a line has no answer on it");
      assert.deepEqual([...new Set(await needs.locator("li[data-folded]").evaluateAll((items) => items.map((item) => Math.round(item.getBoundingClientRect().height))))], [37], "36 px and the line between");
      await fits("fifteen");
      await save();
      if (height > 640) {
        await needs.getByRole("button", { name: "Show 7 more" }).focus();
        await page.keyboard.press("Enter");
        assert.equal(await page.evaluate(() => [...document.querySelectorAll("li[data-desk-row]")].indexOf(document.activeElement.closest("li"))), 8, "the focus is on the first that came");
      }
      const line = needs.locator("li[data-folded]").first();
      const id = await line.getAttribute("data-desk-row");
      await line.getByRole("button").click();
      await needs.locator(`li[data-desk-row="${id}"]`).getByRole("group").waitFor();
      await page.close();
    }

    // ---- the keyboard from the message box and back ----
    {
      const { page, desk } = await visit("waiting", "keys");
      await desk.getByRole("region", { name: "Needs you" }).waitFor();
      const field = page.locator("[data-composer-box] textarea");
      const at = () => page.evaluate(() => document.activeElement.closest("[data-desk-row]")?.dataset.deskRow ?? document.activeElement.tagName);
      await field.focus();
      await page.keyboard.press("ArrowUp");
      assert.equal(await at(), "run:run-1");
      await page.keyboard.press("Escape");
      assert.equal(await at(), "TEXTAREA");
      await page.keyboard.type("a");
      await page.keyboard.press("ArrowUp");
      assert.equal(await at(), "TEXTAREA", "with something written the key is the text's");
      await page.close();
    }

    // ---- one whole row in the lowest window ----
    if (width === NARROW) {
      const { page, desk } = await visit("waiting", "low");
      const row = desk.locator("li[data-desk-row]").first();
      await row.waitFor();
      const seen = () => row.evaluate((element) => { const view = document.querySelector('[data-testid="front-desk"]').getBoundingClientRect(); const box = element.getBoundingClientRect(); return box.top >= view.top && box.bottom <= view.bottom + 1; });
      assert.equal(await seen(), true, "the first row is there with its buttons");
      await page.locator("[data-composer-box]").click();
      await page.getByTestId("new-session-toolbar").waitFor();
      // Lower still, as with large text: the page and the box scroll as one.
      await page.setViewportSize({ width, height: 400 });
      await page.locator("[data-composer-box] textarea").scrollIntoViewIfNeeded();
      assert.equal(await page.evaluate(() => { const box = document.querySelector("[data-composer-box]").getBoundingClientRect(); return box.height > 100 && box.top >= 0; }), true);
      await page.close();
    }

    // ---- an answer that failed, one that came too late ----
    for (const [scene, said] of [["failed", /Not sent: The runtime did not answer in time\. Try again, or open it\./], ["late", /^Already closed\. Your answer came too late/]]) {
      const { page, desk, fits, save } = await visit(scene);
      const row = desk.locator('li[data-desk-row="migrate"]');
      const allow = row.getByRole("button", { name: "Allow", exact: true });
      // It is one of the lines: a press unfolds it, and only then is there an answer on it.
      await row.getByRole("button").click();
      await allow.waitFor();
      await allow.scrollIntoViewIfNeeded();
      await page.waitForTimeout(700);
      await allow.click();
      await row.getByText(said).waitFor();
      assert.equal(await row.getByRole("button", { name: "Allow", exact: true }).count(), scene === "failed" ? 1 : 0);
      await fits(scene);
      await save();
      await page.close();
    }

    // ---- nothing waiting, still looking, and a machine that is away ----
    {
      const { page, desk, fits, save } = await visit("calm");
      await desk.getByText("Nothing needs you.", { exact: true }).waitFor();
      await desk.getByRole("button", { name: /^3 working/ }).waitFor();
      const calmTop = await boxTop(page);
      assert.equal(await page.locator("[data-composer-box][data-one-line]").count(), 0, "with nothing above it the message box is whole, also in a low window");
      await fits("calm");
      await save();
      await page.close();

      const loading = await visit("loading");
      await loading.desk.getByText("Looking at what needs you…").waitFor();
      assert.equal(await boxTop(loading.page), calmTop, "the message box is where it is when all is known");
      await loading.save();
      await loading.page.close();

      const away = await visit("away", "source-away");
      await away.desk.getByRole("heading", { level: 1, name: "Nothing needs you so far" }).waitFor();
      await away.desk.getByText("build-01 is not connected, so what waits there is not known.", { exact: true }).waitFor();
      assert.equal(await away.desk.getByRole("button", { name: "Look again" }).count(), 0, "a machine that is only offline is no fault to look into");
      assert.equal(await away.desk.getByText(/you are clear|^Nothing needs you\.?$/).count(), 0, "nobody is told they are clear");
      await away.fits("away");
      await away.save();
      await away.page.close();
    }

    // ---- only a machine that is away: the greeting, and one line about it ----
    {
      const { page, desk, fits, save } = await visit("calm-away");
      await desk.getByRole("heading", { level: 1 }).waitFor();
      await desk.getByText("Nothing needs you so far. build-01 is not connected, so what waits there is not known.", { exact: true }).waitFor();
      assert.equal(await desk.getByRole("heading", { level: 1 }).textContent(), await page.getByTestId("new-session-heading").getByRole("heading").textContent(), "the greeting stays");
      await fits("calm-away");
      await save();
      await page.close();
    }

    // ---- typing while the queue arrives ----
    {
      const { page, desk } = await visit("slow");
      const field = page.locator("[data-composer-box] textarea");
      await field.click();
      await page.keyboard.type("fix the slow ");
      const before = await boxTop(page);
      await page.evaluate(() => window.__LET__());
      await page.keyboard.type("search");
      await desk.getByRole("region", { name: "Needs you" }).waitFor();
      await page.keyboard.type(" page");
      assert.equal(await field.inputValue(), "fix the slow search page");
      assert.equal(await boxTop(page), before, "the message box did not move");
      assert.equal(await field.evaluate((element) => element === document.activeElement), true, "and kept the focus");
      await page.close();
    }

    // ---- finished work put aside, and the same number in the sidebar once Home is left ----
    {
      const { page, desk, save } = await visit("waiting");
      await page.evaluate(() => { window.__ASIDE__ = []; window.__PW_STUB__.answers.set_session_set_aside = (args) => { window.__ASIDE__.push(args); return null; }; });
      const row = desk.locator('li[data-ready-row="copy"]');
      await row.scrollIntoViewIfNeeded();
      await row.hover();
      await row.getByRole("button", { name: "Set Shorten the empty states aside until tomorrow" }).waitFor();
      await save("set-aside");
      await row.getByRole("button", { name: /aside until tomorrow$/ }).click();
      await page.getByText("Set aside until tomorrow").first().waitFor();
      await page.mouse.move(5, 5);
      await row.waitFor({ state: "detached" });
      assert.equal(await page.evaluate(() => window.__ASIDE__.length), 1);
      await desk.getByRole("heading", { level: 1, name: "Five answers needed from you" }).waitFor();
      await page.getByRole("button", { name: /^Overview/ }).first().click();
      assert.match(await page.getByTestId("needs-you-line").textContent(), /^5 things need you/, "the sidebar counts what Home counts");
      await page.close();
    }

    // ---- a page magnified until it is very low: it opens at its first sentence, with the box in sight ----
    {
      const page = await open(browser, server.url, { cloud: false, localProjects: 2 }, { width: 760, height: 400 }, { extra: `(${setup})(${JSON.stringify({ scene: "waiting", mode, head: HEAD })});` });
      page.setDefaultTimeout(15_000);
      at = page;
      await page.getByRole("button", { name: /^Home/ }).first().click();
      await page.getByRole("heading", { level: 1, name: "Five answers needed from you" }).waitFor();
      await page.waitForTimeout(300);
      const seen = (locator) => locator.evaluate((element) => { const { top, bottom } = element.getBoundingClientRect(); return top >= 0 && bottom <= innerHeight; });
      assert.equal(await seen(page.getByRole("heading", { level: 1, name: "Five answers needed from you" })), true, "the sentence is in sight");
      assert.equal(await seen(page.locator("[data-composer-box]")), true, "and so is the message box");
      await page.close();
    }
    console.log(`ok   front desk ${mode} ${width}px: one queue, answers in place, fifteen, the keyboard, proof and merge, calm, away, and a message box that stays`);
  }
} catch (error) {
  // What was on screen when it went wrong.
  if (shots) await at?.screenshot({ path: join(shots, "wrong.png") }).catch(() => {});
  throw error;
} finally {
  await browser.close();
  server.close();
}
