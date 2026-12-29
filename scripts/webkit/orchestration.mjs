#!/usr/bin/env node
// PRO-274, PRO-275, PRO-278, PRO-279: a session's Run view and Settings → Runs in WebKit,
// at the window's wide and narrow sizes, light and dark: a plan waiting for
// approval, a run with workers and results being checked, a piece blocked
// after three tries with the done-check that failed, a merge stopped on a
// conflict with the three ways out of it, a planned run of a project that asks
// for no approval with its Start run (PRO-365), a session with no run,
// and the settings with the routing table. A synthetic run
// behind the Tauri stub; nothing is started, and Approve, Edit, Stop and the
// settings are answered by the stub the way the engine answers them.
// pnpm build && node scripts/webkit/orchestration.mjs
// Set ORCHESTRATION_SHOTS to a directory to also save screenshots.
import { join } from "node:path";
import { launch, open, openConversation, openSettingsSection, report, serve } from "./harness.mjs";

const shots = process.env.ORCHESTRATION_SHOTS;
const GOAL = "Move settings reads to the typed store";

function setup({ mode, scene, enabled }) {
  localStorage.setItem("raccoon.mode", mode);
  localStorage.setItem("raccoon.prefs", JSON.stringify({ panelOpen: false, lastAgent: "claude" }));
  const answers = window.__PW_STUB__.answers;
  const session = answers.list_sessions[0];
  session.title = "Move settings reads to the typed store";
  session.tabs = [session.tabs[0]];
  // The sidebar names a row by its session or by its one agent, as its layout has it.
  session.tabs[0].title = session.title;
  session.tabs[0].status = "completed";
  // The lead's own model and effort: the Run view's Lead card (18.01).
  Object.assign(session.tabs[0], { harness: "claude", model: "fable", effort: "medium" });
  const at = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
  const model = (id, label, efforts) => ({ id, label, harness: "claude", efforts, defaultEffort: "medium", acceptsImages: true, isDefault: id === "sonnet", upgrade: null, description: null, alias: true, resolved: null });
  answers.list_models = [model("haiku", "Haiku 5.5", []), model("sonnet", "Sonnet 5.5", ["low", "medium", "high"]), model("opus", "Opus 5.5", ["low", "medium", "high", "max"]), model("fable", "Fable 5.2", ["low", "medium", "high", "max"])];
  // What each tier of the routing table runs on today, as `orchestrator_tier_models` answers.
  const full = ["low", "medium", "high", "xhigh", "max"];
  const tier = (id, label, efforts, defaultEffort) => ({ id, label, efforts, defaultEffort });
  answers.orchestrator_tier_models = {
    claude: { small: tier("haiku", "Haiku 5.5", [], null), mid: tier("sonnet", "Sonnet 5.5", full, "high"), large: tier("opus", "Opus 5.5", full, "high"), top: tier("fable", "Fable 5.2", full, "high") },
    codex: { small: tier("gpt-6-luna", "GPT-6 Luna", ["low", "medium"], "low"), mid: tier("gpt-6.1-terra", "GPT-6.1 Terra", full, "low"), large: tier("gpt-6.1-sol", "GPT-6.1 Sol", full, "low"), top: tier("gpt-6-astra", "GPT-6 Astra", full, "medium") },
  };

  const piece = (id, title, extra) => ({
    id, title, owns: [], dependsOn: [], kind: "scoped-code", agent: "claude", model: "sonnet", effort: "medium", readsUntrusted: false, attempts: 0, state: "queued",
    brief: { goal: title, why: "", scope: "", outOfScope: "", known: [], readFirst: [], limits: [] }, ...extra,
  });
  const pieces = [
    piece("map", "Map every settings read", { kind: "search", model: "haiku", effort: undefined, reviewOnly: true, reviewOnlyReason: "A list to read: no command can say it is complete.", doneChecks: [{ type: "review", text: "the list covers every `settings::get` call" }], estimate: { low: 0.05, high: 0.05 } }),
    piece("store", "Typed store module and migration", { kind: "code", model: "opus", owns: ["src-tauri/src/store/settings/"], dependsOn: ["map"], doneChecks: [{ type: "command", run: "cargo t store::settings" }, { type: "review", text: "Unknown keys in an existing file survive a save." }], estimate: { low: 1.6, high: 2.4 } }),
    piece("session", "Move session code to the store", {
      owns: ["src-tauri/src/session.rs", "src-tauri/src/session_ops.rs"], dependsOn: ["store"], doneChecks: [{ type: "command", run: "cargo t session" }, { type: "command", run: "! rg -q 'settings::get' src-tauri/src/session.rs src-tauri/src/session_ops.rs" }], estimate: { low: 0.5, high: 0.9 },
      brief: {
        goal: "Every settings read in the session code goes through the typed store.", why: "Piece 6 documents the keys; it needs the final names from this piece.",
        scope: "The session code.", outOfScope: "the store itself, pipeline and CLI code.", known: ["The store API from piece 2.", "The 17 call sites listed by piece 1 for these files."],
        readFirst: ["store/settings/mod.rs", "docs/SETTINGS.md"], limits: [],
      },
    }),
    piece("pipeline", "Move pipeline code to the store", { owns: ["src-tauri/src/issue_pipeline/"], dependsOn: ["store"], doneChecks: [{ type: "command", run: "! rg -q 'settings::get' src-tauri/src/issue_pipeline" }], estimate: { low: 0.5, high: 0.9 } }),
    piece("cli", "Move CLI code to the store", { owns: ["src-tauri/src/cli.rs", "src-tauri/src/control.rs"], dependsOn: ["store"], doneChecks: [{ type: "command", run: "cargo t control" }], estimate: { low: 0.5, high: 0.9 } }),
    piece("docs", "Update the docs and the CLI guide from the linked issue thread", { owns: ["docs/", "skill-guides/"], dependsOn: ["session", "pipeline", "cli"], reviewOnly: true, reviewOnlyReason: "Prose: nothing to run.", doneChecks: [{ type: "review", text: "every documented key exists" }, { type: "vote", text: "No key's meaning changed in the rewrite.", voters: 3, threshold: 2 }], readsUntrusted: true }),
  ];
  const shown = (run) => {
    const known = run.pieces.filter((piece) => piece.estimate);
    const done = (id) => run.pieces.find((piece) => piece.id === id)?.state === "done";
    // What each piece's tries cost, and the run's workers together: `engine::shown`.
    const cost = (piece) => { const known = (piece.tries ?? []).filter((attempt) => attempt.costUsd != null); return known.length ? known.reduce((sum, attempt) => sum + attempt.costUsd, 0) : null; };
    const costs = run.pieces.map(cost).filter((value) => value != null);
    return {
      ...run,
      pieces: run.pieces.map((piece) => ({ ...piece, costUsd: cost(piece), costUnpricedModels: [] })),
      maxTries: 3,
      costUsd: costs.length ? costs.reduce((sum, value) => sum + value, 0) : null,
      costUnpricedModels: [],
      // What every verifier session used, apart from the workers: `engine::shown`.
      verifierTokens: (() => { const used = run.pieces.flatMap((piece) => piece.tries ?? []).flatMap((attempt) => attempt.verification?.review?.verifiers ?? []).filter((one) => one.tokens).map((one) => one.tokens.input + one.tokens.output + one.tokens.cacheRead + one.tokens.cacheWrite); return used.length ? used.reduce((sum, value) => sum + value, 0) : null; })(),
      estimate: known.length ? { low: known.reduce((sum, piece) => sum + piece.estimate.low, 0), high: known.reduce((sum, piece) => sum + piece.estimate.high, 0) } : null,
      unestimated: run.pieces.length - known.length,
      mergeOrder: run.mergeOrder ?? run.pieces.map((piece) => piece.id),
      mergeUnderWay: !!run.mergeUnderWay,
      ready: run.state === "running" ? run.pieces.filter((piece) => piece.state === "queued" && piece.dependsOn.every(done)).map((piece) => piece.id) : [],
      waiting: run.pieces.filter((piece) => piece.state === "queued").map((piece) => ({ piece: piece.id, on: piece.dependsOn.filter((id) => !done(id)) })),
    };
  };
  // Today at 16:10, the 5h window's reset.
  const resets = (() => { const now = new Date(); return new Date(now.getFullYear(), now.getMonth(), now.getDate(), 16, 10).getTime(); })();
  // As a runtime with PRO-280 sends it: the run's own limits, and what it has used of a subscription's window.
  const base = {
    id: "01a1cabc-2fa5-7380-8770-af2097ca9149", lead: { sessionId: session.id, tabId: session.tabs[0].id }, projectPath: session.projectPath, goal: "Move settings reads to the typed store", budget: { points: 25 }, workerMode: "bypassPermissions", created: at(20), modified: at(1),
    limits: { workers: 4, dollars: 15, points: 25, ceiling: 85 }, usage: { dollars: 0, subscription: true, windows: [{ agent: "claude", key: "five_hour", label: "5h", percent: 41, start: 32, resetsAt: resets, points: 9 }] },
  };
  const worker = (id) => ({ sessionId: `worker-${id}`, tabId: `worker-${id}-tab` });
  const started = (id, state, note, attempts = 1) => ({ state, note, attempts, worker: worker(id), branch: `raccoon/${id}-piece`, startedMode: "bypassPermissions" });
  // How a result was checked (PRO-278): the gates TerminalX ran itself, and the verifier where one was asked.
  const gate = (name, passed = true, detail) => ({ gate: name, passed, ...(detail ? { detail } : {}) });
  const ran = (run, exitCode, millis, output) => ({ run, exitCode, passed: exitCode === 0, millis, ...(output ? { output } : {}) });
  const commands = (...runs) => ({ gate: "commands", passed: runs.every((command) => command.passed), commands: runs });
  const verifier = (id, extra = {}) => ({ session: { sessionId: `worker-${id}`, tabId: `worker-${id}-verifier` }, model: "sonnet", effort: "medium", ...extra });
  const tried = (id, model, effort, tierName, costUsd, verification, report, outputTokens) => [{ step: "first", model, effort, tier: tierName, worker: worker(id), branch: `raccoon/${id}-piece`, outcome: "done", costUsd, verification, report, outputTokens, started: at(13), ended: at(4) }];
  const running = {
    // Review only: no command to run, so a verifier read the list.
    map: { ...started("map", "done", "41 call sites in 9 files."), tier: "small", tries: tried("map", "haiku", undefined, "small", 0.04, {
      outcome: "passed", facts: { files: [], changedLines: 0, commit: "9d2c1b0" }, gates: [gate("report"), gate("scope"), gate("branch"), gate("review", true, "The verifier passed it.")],
      review: { reasons: ["No command proves this piece: it is checked by review alone."], voters: 1, threshold: 1, promptChars: 3100, verifiers: [verifier("map", { verdict: "pass", tokens: { input: 2900, output: 240, cacheRead: 0, cacheWrite: 0 } })] },
    }, { result: "41 call sites in 9 files.", evidence: ["`rg -n 'settings::get' src-tauri/src`: 41 matches in 9 files"], couldNotRead: ["src-tauri/src/generated/settings_schema.rs: generated at build time, not in the checkout"] }, 6_800) },
    // Accepted by the gates, then read because the plan asks for a review.
    store: { ...started("store", "done", "Store added, 14 tests pass. Unknown keys are kept on save."), tier: "large", tries: tried("store", "opus", "medium", "large", 1.82, {
      outcome: "passed", facts: { files: ["src-tauri/src/store/settings/mod.rs", "src-tauri/src/store/settings/migrate.rs", "src-tauri/src/store/mod.rs"], changedLines: 312, commit: "4c1e9a7",
        changes: [{ path: "src-tauri/src/store/settings/mod.rs", added: 212 }, { path: "src-tauri/src/store/settings/migrate.rs", added: 96 }, { path: "src-tauri/src/store/mod.rs", added: 3, removed: 1 }] },
      gates: [gate("report"), gate("scope", true, "3 files changed, all within what the piece owns."), gate("branch"), commands(ran("cargo t store::settings", 0, 37_600)), gate("review", true, "The verifier passed it.")],
      review: { reasons: ["The plan asks for a review of this piece."], voters: 1, threshold: 1, promptChars: 21_400, verifiers: [verifier("store", { verdict: "pass", tokens: { input: 6100, output: 310, cacheRead: 0, cacheWrite: 0 } })] },
    }, {
      result: "Added a typed settings store with a one-way migration from the old JSON file. Reads go through one module; unknown keys are kept on save.",
      evidence: ["cargo t store::settings: exit 0 · 14 passed", "cargo clippy -p raccoon: exit 0"],
      changed: { files: ["src-tauri/src/store/settings/mod.rs", "src-tauri/src/store/settings/migrate.rs", "src-tauri/src/store/mod.rs"], branch: "raccoon/store-piece", commit: "4c1e9a7" },
      uncertain: ["Whether the Windows settings path needs the same migration; no Windows build was run."],
    }, 41_300) },
    session: { ...started("session", "running"), tier: "mid", tries: [{ step: "first", model: "sonnet", effort: "medium", tier: "mid", worker: worker("session"), branch: "raccoon/session-piece", costUsd: 0.61, started: at(6) }] },
    // Its commands passed; it touches a security area, so a verifier is reading the diff.
    pipeline: { ...started("pipeline", "verifying", "12 reads moved"), tier: "mid", tries: tried("pipeline", "sonnet", "medium", "mid", 0.74, {
      facts: { files: ["src-tauri/src/issue_pipeline/engine.rs", "src-tauri/src/issue_pipeline/cloud_merge.rs"], changedLines: 148, securityAreas: ["authorization"], commit: "b71f03e" },
      gates: [gate("report"), gate("scope", true, "2 files changed, all within what the piece owns."), gate("branch"), commands(ran("! rg -q 'settings::get' src-tauri/src/issue_pipeline", 0, 400))],
      review: { reasons: ["The change touches a security area: authorization."], voters: 1, threshold: 1, promptChars: 17_900, verifiers: [verifier("pipeline")] },
    }) },
    // Its first try's done-check failed; a second worker is at it, on more effort.
    cli: { ...started("cli", "running", undefined, 2), effort: "high", tier: "mid", worker: { sessionId: "worker-cli-2", tabId: "worker-cli-2-tab" }, tries: [
      { step: "first", model: "sonnet", effort: "medium", tier: "mid", worker: { sessionId: "worker-cli-1", tabId: "worker-cli-1-tab" }, branch: "raccoon/cli-piece", outcome: "checkFailed", costUsd: 0.61, started: at(12), ended: at(5),
        detail: "The result did not pass the command checks check, which TerminalX ran on it after the worker reported done.",
        verification: { outcome: "failed", facts: { files: ["src-tauri/src/cli.rs"], changedLines: 90, commit: "0aa41c2" }, gates: [gate("report"), gate("scope"), gate("branch"), commands(ran("cargo t control", 101, 41_000, "test control::tests::create_reads_default_mode ... FAILED\ntest control::tests::create_reads_project_mode ... FAILED\ntest result: FAILED. 10 passed; 2 failed"))] } },
      { step: "effort", model: "sonnet", effort: "high", tier: "mid", worker: { sessionId: "worker-cli-2", tabId: "worker-cli-2-tab" }, branch: "raccoon/cli-try2-piece", costUsd: 0.31, started: at(2) },
    ] },
    docs: {},
  };
  // A piece blocked after three tries (design 18.03): four pieces done, the fifth out of tries, the sixth waiting on it.
  const attempt = (id, n, step, model, effort, tierName, outcome, detail, costUsd) => ({ step, model, effort, tier: tierName, worker: { sessionId: `worker-${id}-${n}`, tabId: `worker-${id}-${n}-tab` }, branch: `raccoon/${id}${n > 1 ? `-try${n}` : ""}-piece`, outcome, detail, costUsd, started: at(40 - n * 8), ended: at(36 - n * 8) });
  const once = (id, model, effort, tierName, note, costUsd) => ({ ...started(id, "done", note), tier: tierName, tries: [attempt(id, 1, "first", model, effort, tierName, "done", note, costUsd)] });
  const blocked = {
    map: once("map", "haiku", undefined, "small", "41 call sites in 9 files", 0.04),
    store: once("store", "opus", "medium", "large", "Store added, 14 tests pass", 1.82),
    session: once("session", "sonnet", "medium", "mid", "17 reads moved", 0.88),
    pipeline: {
      ...started("pipeline", "done", "12 reads moved", 2), tier: "mid", effort: "high",
      tries: [
        attempt("pipeline", 1, "first", "sonnet", "medium", "mid", "partial", "The worker reported partial: two call sites read a key the store does not have yet.", 0.38),
        { ...attempt("pipeline", 2, "effort", "sonnet", "high", "mid", "done", "12 reads moved", 0.59), verification: {
          outcome: "passed", facts: { files: ["src-tauri/src/issue_pipeline/engine.rs"], changedLines: 148, securityAreas: ["authorization"], commit: "b71f03e" },
          gates: [gate("report"), gate("scope"), gate("branch"), commands(ran("! rg -q 'settings::get' src-tauri/src/issue_pipeline", 0, 400)), gate("review", true, "The verifier passed it.")],
          review: { reasons: ["The change touches a security area: authorization."], voters: 1, threshold: 1, promptChars: 17_900, verifiers: [verifier("pipeline-2", { verdict: "pass", tokens: { input: 5400, output: 180, cacheRead: 0, cacheWrite: 0 } })] },
        } },
      ],
    },
    cli: {
      ...started("cli", "blocked", "Blocked after 3 tries: sonnet at medium, then sonnet at high, then opus at medium. It used all 3 tries. Last failure: The done-check did not hold: cargo t control", 3),
      model: "opus", effort: "medium", tier: "large", worker: { sessionId: "worker-cli-3", tabId: "worker-cli-3-tab" }, branch: "raccoon/cli-try3-piece",
      tries: [
        { ...attempt("cli", 1, "first", "sonnet", "medium", "mid", "checkFailed", "The result did not pass the command checks check.", 0.61), verification: { outcome: "failed", gates: [gate("report"), gate("scope"), gate("branch"), commands(ran("cargo t control", 101, 39_000, "test control::tests::create_reads_default_mode ... FAILED\ntest control::tests::create_reads_project_mode ... FAILED"))] } },
        { ...attempt("cli", 2, "effort", "sonnet", "high", "mid", "checkFailed", "The result did not pass the command checks check.", 0.92), verification: { outcome: "failed", gates: [gate("report"), gate("scope"), gate("branch"), commands(ran("cargo t control", 101, 40_000, "test control::tests::create_reads_default_mode ... FAILED"))] } },
        { ...attempt("cli", 3, "tier", "opus", "medium", "large", "checkFailed", "The result did not pass the command checks check.", 2.18), outputTokens: 58_400, verification: {
          outcome: "failed", facts: { files: ["src-tauri/src/cli.rs", "src-tauri/src/control.rs"], changedLines: 96, commit: "e19c7d4" },
          gates: [gate("report"), gate("scope"), gate("branch"), commands(ran("cargo t control", 101, 41_000, "running 12 tests\ntest control::tests::create_reads_default_mode ... FAILED\nleft: Some(\"manual\")  right: Some(\"auto\")\ncontrol.rs:1184"))],
        }, report: {
          result: "The default mode now comes from the store, but `sessions_create` still reads the old file when the project has an override. That path is in `src-tauri/src/store/settings/mod.rs`, which piece 2 owns.",
          evidence: ["cargo t control: exit 101", "src-tauri/src/control.rs:1184"],
          changed: { files: ["src-tauri/src/cli.rs", "src-tauri/src/control.rs"], branch: "raccoon/cli-try3-piece", commit: "e19c7d4" },
          notDone: ["The override path in src-tauri/src/store/settings/mod.rs: outside this piece's files"],
        } },
      ],
      // What `engine::shown` names outside its files, from that report.
      outside: [{ path: "src-tauri/src/store/settings/mod.rs", owner: "store" }],
    },
    docs: {},
  };
  // A merge stopped on a conflict (design 18.04): the first piece only read, three branches are in, the fifth
  // conflicts with the third, and the sixth waits for it.
  const into = "settings-typed-store";
  const accepted = (id, model, effort, tierName, note, costUsd, commit, files) => {
    const piece = once(id, model, effort, tierName, note, costUsd);
    piece.tries[0].verification = { outcome: "passed", facts: { files, changedLines: files.length * 40, commit }, gates: [gate("report"), gate("scope"), gate("branch"), commands(ran("cargo t", 0, 30_000))] };
    return { ...piece, branch: `piece-${id}` };
  };
  const mergedAs = (commit, before, after, millis) => ({ merge: { state: "merged", commit, before, after, check: ran("cargo t && pnpm test", 0, millis), at: at(3) } });
  const merging = {
    map: { ...accepted("map", "haiku", undefined, "small", "41 call sites in 9 files", 0.04, "0a41c2e77a12", []), merge: { state: "nothingToMerge", commit: "0a41c2e77a12", before: "0a41c2e77a12", at: at(9) } },
    store: { ...accepted("store", "opus", "medium", "large", "Store added, 14 tests pass", 1.82, "1b7d04e2c9aa", ["src-tauri/src/store/settings/mod.rs"]), ...mergedAs("1b7d04e2c9aa", "0a41c2e77a12", "4c1e9a7b20d1", 131_000) },
    session: { ...accepted("session", "sonnet", "medium", "mid", "17 reads moved", 0.88, "2c88e1f0a3b4", ["src-tauri/src/session.rs", "src-tauri/src/session_ops.rs"]), ...mergedAs("2c88e1f0a3b4", "4c1e9a7b20d1", "9b02f3d5e6f7", 124_000) },
    pipeline: { ...accepted("pipeline", "sonnet", "medium", "mid", "12 reads moved", 0.74, "3d99f2a1b4c5", ["src-tauri/src/issue_pipeline/engine.rs"]), ...mergedAs("3d99f2a1b4c5", "9b02f3d5e6f7", "e77a120c3d4e", 129_000) },
    cli: {
      ...accepted("cli", "opus", "medium", "large", "CLI reads moved", 2.18, "a31c55e9f0a1", ["src-tauri/src/cli.rs", "src-tauri/src/control.rs", "src-tauri/src/session_ops.rs"]),
      merge: {
        state: "conflict", commit: "a31c55e9f0a1", before: "e77a120c3d4e", at: at(1),
        files: [
          { path: "src-tauri/src/control.rs", hunks: 2, line: 1184, with: ["session"], excerpt: `<<<<<<< ${into}\nlet mode = store.session().default_mode();\n=======\nlet mode = store.cli().default_mode(project);\n>>>>>>> piece-cli` },
          { path: "src-tauri/src/session_ops.rs", hunks: 1, line: 212, with: ["session"], owner: "session", excerpt: `<<<<<<< ${into}\nlet settings = store.session();\n=======\nlet settings = store.cli();\n>>>>>>> piece-cli` },
        ],
      },
    },
    docs: { ...accepted("docs", "sonnet", "medium", "mid", "Every documented key exists", 0.52, "6f00a1b2c3d4", ["docs/SETTINGS.md"]), dependsOn: ["cli"] },
  };
  const order = pieces.map((piece) => piece.id);
  const mergingRun = { ...base, state: "merging", approval: { at: at(52) }, integrationCheck: "cargo t && pnpm test", mergeOrder: order, mergeUnderWay: false, merge: { into, stoppedAt: "cli", checkedHead: "e77a120c3d4e", at: at(1) }, pieces: pieces.map((piece) => ({ ...piece, ...merging[piece.id] })) };
  const state = {
    run: scene === "none" ? null
      : scene === "merging" ? mergingRun
      // A blocked piece leaves the run running: it waits on the person (PRO-361).
      : scene === "blocked" ? { ...base, state: "running", approval: { at: at(46) }, pieces: pieces.map((piece) => ({ ...piece, ...blocked[piece.id] })) }
      : scene === "running" ? { ...base, state: "running", approval: { at: at(14) }, pieces: pieces.map((piece) => ({ ...piece, ...running[piece.id] })) }
      // PRO-365: approval is off for the project, and the 7d window is far enough in for the plan's warning.
      : scene === "planned" ? { ...base, state: "planned", usage: { dollars: 0, subscription: true, windows: [{ agent: "claude", key: "seven_day", label: "7d", percent: 65, resetsAt: resets, points: 0 }] }, fit: ["The Claude 7d window is at 65%. This run may use up to 25 points, but it stops at 85%, about 20 points from now."], pieces }
      : { ...base, state: "awaitingApproval", pieces },
    // Every value Settings → Runs shows, as `orchestrator_settings` answers.
    settings: { requireApproval: true, pieceLimit: 8, workerMode: "bypassPermissions", workersPerRun: 4, workersAtOnce: 8, budgetDollars: 15, budgetPoints: 25, windowCeiling: 85, stallMinutes: 10, reviewDiffLines: 400, projects: {} },
    experimental: { nativeCodex: false, orchestratorRuns: enabled },
  };
  window.__RUNS__ = { state, calls: [] };
  const called = (name, args) => window.__RUNS__.calls.push({ name, args });
  const announce = () => window.__PW_STUB__.emit("orchestration_run", shown(state.run));
  Object.assign(answers, {
    experimental_settings: () => state.experimental,
    set_experimental_settings: ({ orchestratorRuns }) => (state.experimental = { ...state.experimental, ...(orchestratorRuns === undefined ? {} : { orchestratorRuns }) }),
    orchestration_run_for_session: () => (state.run ? shown(state.run) : null),
    orchestration_approve: (args) => {
      called("approve", args);
      state.run = { ...state.run, state: "running", approval: { at: new Date().toISOString() }, pieces: state.run.pieces.map((piece) => (piece.dependsOn.length ? piece : { ...piece, ...started(piece.id, "running") })) };
      return { run: shown(state.run), started: ["map"], waiting: [], failed: [] };
    },
    // PRO-365: a person's Start run on a planned run, as `engine::start_planned` answers it.
    orchestration_start: (args) => {
      called("start", args);
      state.run = { ...state.run, state: "running", fit: [], startedByPerson: { at: new Date().toISOString() }, pieces: state.run.pieces.map((piece) => (piece.dependsOn.length ? piece : { ...piece, ...started(piece.id, "running") })) };
      return { run: shown(state.run), started: ["map"], waiting: [], failed: [] };
    },
    orchestration_set_limits: (args) => {
      called("setLimits", args);
      state.run = { ...state.run, limits: args.limits, limitsEdited: true };
      return shown(state.run);
    },
    orchestration_stop: (args) => {
      called("stop", args);
      const waited = state.run.state === "awaitingApproval";
      state.run = { ...state.run, state: "stopped", reason: waited ? "A person discarded the plan." : "A person stopped the run.", pieces: state.run.pieces.map((piece) => (piece.state === "done" ? piece : { ...piece, state: "stopped" })) };
      return { run: shown(state.run), stopped: [], failed: [] };
    },
    // The engine's answers to the three ways out of a conflict, and to going on with the merge.
    orchestration_merge: (args) => {
      called("merge", args);
      // Left out, the piece no longer stops the merge: what waited only on the stop is merged, what depends on it still waits.
      state.run = { ...state.run, merge: { ...state.run.merge, stoppedAt: args.skip.length ? undefined : state.run.merge.stoppedAt }, pieces: state.run.pieces.map((piece) => (args.skip.includes(piece.id) ? { ...piece, merge: { ...piece.merge, state: "skipped", files: [], note: "Left out of this merge on request." } } : piece)) };
      return shown(state.run);
    },
    orchestration_send_back: (args) => {
      called("sendBack", args);
      state.run = { ...state.run, state: "running", merge: { ...state.run.merge, stoppedAt: undefined }, pieces: state.run.pieces.map((piece) => (piece.id === args.piece ? { ...piece, state: "running", note: "Sent back to its worker: its accepted result could not be merged.", merge: undefined, tries: piece.tries.map((attempt) => ({ ...attempt, outcome: undefined, ended: undefined, verification: undefined })) } : piece)) };
      return shown(state.run);
    },
    orchestration_resolve_in_lead: (args) => {
      called("resolveInLead", args);
      return shown(state.run);
    },
    // A blocked piece's four ways on (PRO-361), as the engine answers them.
    orchestration_take_over: (args) => {
      called("takeOver", args);
      state.run = { ...state.run, pieces: state.run.pieces.map((piece) => (piece.id === args.piece ? { ...piece, state: "lead", note: "Taken over by the lead: it finishes the piece in its own checkout.", tries: [...piece.tries, { step: "lead", model: "fable", worker: base.lead, fromCommit: "e77a120c3d4e", started: new Date().toISOString() }] } : piece)) };
      return shown(state.run);
    },
    orchestration_widen: (args) => {
      called("widen", args);
      state.run = { ...state.run, pieces: state.run.pieces.map((piece) => (piece.id === args.piece ? { ...piece, ...started(piece.id, "running"), owns: [...piece.owns, ...args.own], outside: undefined, tries: [...piece.tries, { step: "widened", model: piece.model, effort: piece.effort, tier: piece.tier, worker: worker(`${piece.id}-4`), started: new Date().toISOString() }] } : piece)) };
      return shown(state.run);
    },
    orchestration_note: (args) => {
      called("note", args);
      state.run = { ...state.run, pieces: state.run.pieces.map((piece) => (piece.id === args.piece ? { ...piece, state: "running", note: "A person sent its worker a note." } : piece)) };
      return shown(state.run);
    },
    orchestration_skip: (args) => {
      called("skip", args);
      const out = new Set([args.piece]);
      for (const piece of state.run.pieces) if (piece.state === "queued" && piece.dependsOn.some((on) => out.has(on))) out.add(piece.id);
      state.run = { ...state.run, pieces: state.run.pieces.map((piece) => (out.has(piece.id) ? { ...piece, state: "skipped", note: piece.id === args.piece ? "Skipped by a person: the run goes on without it, and it is not merged." : `Skipped with piece ${args.piece}, which it depends on.` } : piece)) };
      if (state.run.pieces.every((piece) => piece.state === "done" || piece.state === "skipped")) state.run = { ...state.run, state: "merging" };
      return shown(state.run);
    },
    orchestration_update_plan: (args) => {
      called("updatePlan", args);
      // The engine's own answer to a piece with no done-check, in the form the window receives it.
      const blank = args.plan.pieces.find((piece) => !piece.doneChecks.some((check) => check.type === "command") && !piece.reviewOnly);
      if (blank) throw `{"code":"no_command_check","message":"Piece ${blank.id} has no \`command\` done-check. Add a command that exits 0 when the piece is done, or set \`reviewOnly: true\` and say why in \`reviewOnlyReason\`.","details":{"piece":"${blank.id}"}}`;
      state.run = {
        ...state.run, goal: args.plan.goal, budget: args.plan.budget, planEdited: true,
        pieces: args.plan.pieces.map((plan) => {
          const before = state.run.pieces.find((piece) => piece.id === plan.id);
          const { goal, why, scope, outOfScope, known, readFirst, limits, ...rest } = plan;
          return { ...before, ...rest, brief: { goal, why, scope, outOfScope, known, readFirst, limits } };
        }),
      };
      return shown(state.run);
    },
    orchestrator_settings: () => state.settings,
    set_orchestrator_settings: ({ patch }) => {
      called("setSettings", patch);
      const { project, routing: cells, resetRouting, ...rest } = patch;
      // Routing cells as the native side takes them: `null` takes an override away.
      const routed = (rows) => {
        const next = resetRouting ? {} : JSON.parse(JSON.stringify(rows ?? {}));
        for (const [kind, columns] of Object.entries(cells ?? {})) {
          for (const [agent, route] of Object.entries(columns)) {
            if (route) (next[kind] ??= {})[agent] = route;
            else if (next[kind]) { delete next[kind][agent]; if (!Object.keys(next[kind]).length) delete next[kind]; }
          }
        }
        return Object.keys(next).length ? next : undefined;
      };
      if (!project) {
        const { routing: before, ...kept } = state.settings;
        const routing = routed(before);
        return (state.settings = { ...kept, ...rest, ...(routing ? { routing } : {}) });
      }
      const own = { ...(state.settings.projects[project] ?? {}) };
      for (const [key, value] of Object.entries(rest)) value === null ? delete own[key] : (own[key] = value);
      const routing = routed(own.routing);
      if (routing) own.routing = routing; else delete own.routing;
      const projects = { ...state.settings.projects, [project]: own };
      if (!Object.keys(own).length) delete projects[project];
      return (state.settings = { ...state.settings, projects });
    },
    orchestrator_limits: ({ projectPath }) => {
      const { projects, ...app } = state.settings;
      return { ...app, ...(projects[projectPath] ?? {}) };
    },
    send_message: (args) => { called("send", args); return { events: [], queued: false }; },
  });
  window.__RUNS__.announce = announce;
}

/** What every scene must hold: nothing scrolls sideways, and no two buttons sit on each other. */
const layoutOf = (view) => view.evaluate((node) => {
  // What is folded away keeps its size but is clipped: it is not on the screen.
  const buttons = [...node.querySelectorAll("button, select")].filter((element) => element.getBoundingClientRect().width > 0 && !element.closest("[inert]")).map((element) => element.getBoundingClientRect());
  const bounds = node.getBoundingClientRect();
  return {
    // What can really be scrolled sideways: a row's highlight reaches past its column on purpose, and moves nothing.
    scrolls: [node, ...node.querySelectorAll("*")].some((element) => element.scrollWidth > element.clientWidth + 1 && ["auto", "scroll"].includes(getComputedStyle(element).overflowX) && !element.matches("select, input, textarea, code, .truncate")),
    // Which, when one does: what to look at.
    scrollers: [node, ...node.querySelectorAll("*")].filter((element) => element.scrollWidth > element.clientWidth + 1 && ["auto", "scroll"].includes(getComputedStyle(element).overflowX) && !element.matches("select, input, textarea, code, .truncate")).map((element) => `${element.tagName.toLowerCase()} "${element.textContent.slice(0, 40)}" ${element.scrollWidth}>${element.clientWidth}`),
    outside: [...node.querySelectorAll("button, select, h1, [data-piece]")].filter((element) => { if (element.closest("[inert], [data-testid=piece-map], [data-testid=piece-board]")) return false; const box = element.getBoundingClientRect(); return box.width > 0 && (box.left < bounds.left - 1 || box.right > bounds.right + 1); }).length,
    overlaps: buttons.some((box, index) => buttons.slice(index + 1).some((other) => box.left < other.right - 0.5 && box.right > other.left + 0.5 && box.top < other.bottom - 0.5 && box.bottom > other.top + 0.5)),
    rows: [...node.querySelectorAll("li[data-piece]")].map((row) => ({ piece: row.dataset.piece, state: row.dataset.pieceState, height: Math.round(row.getBoundingClientRect().height), text: row.textContent })),
    smallest: Math.min(...[...node.querySelectorAll("*")].filter((element) => element.children.length === 0 && element.textContent.trim() && element.getBoundingClientRect().width > 0).map((element) => parseFloat(getComputedStyle(element).fontSize))),
  };
});

/** The model selects of a routing table whose chosen name is wider than the select draws, by its own font. */
const cutModels = (table) => table.evaluate((node) => {
  const pen = document.createElement("canvas").getContext("2d");
  return [...node.querySelectorAll('select[aria-label*=" model for "]')].flatMap((select) => {
    const style = getComputedStyle(select);
    pen.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    const name = select.selectedOptions[0].textContent;
    const room = select.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    return pen.measureText(name).width > room + 1 ? [`${select.getAttribute("aria-label")}: ${name} in ${Math.round(room)}`] : [];
  });
});

/** Where the open piece sits (PRO-383): the window's right column, from the top of the workbench sheet, its header level with the title bar. */
const columnOf = (page) => page.evaluate(() => {
  const panel = document.querySelector('[data-testid="piece-detail"]');
  const bar = document.querySelector('[data-testid="session-breadcrumb"]')?.closest("header");
  const main = panel?.closest("main");
  if (!panel) return null;
  const box = panel.getBoundingClientRect();
  const mainBox = main?.getBoundingClientRect();
  return {
    left: Math.round(box.left), width: Math.round(box.width), top: Math.round(box.top), right: Math.round(window.innerWidth - box.right),
    mainTop: mainBox ? Math.round(mainBox.top) : 0, mainRight: mainBox ? Math.round(window.innerWidth - mainBox.right) : 0,
    // Under its row the piece has no header of its own: the row above names it.
    header: Math.round(panel.querySelector("header")?.getBoundingClientRect().height ?? 0), bar: bar ? Math.round(bar.getBoundingClientRect().height) : null,
    inColumn: !!panel.closest('[data-testid="run-piece-column"]'), heading: panel.querySelector("header")?.textContent ?? "",
  };
});
const inColumn = (column) => !!column && column.inColumn && column.width === 420 && Math.abs(column.top - column.mainTop) <= 1 && Math.abs(column.right - column.mainRight) <= 1 && column.header === column.bar;

/** The text in these elements wraps only after a `/` or at a space, never inside a name (PRO-383). */
const breaksMidWord = (locator) => locator.evaluateAll((items) => items.some((item) => {
  const walker = document.createTreeWalker(item, NodeFilter.SHOW_TEXT);
  const chars = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) for (let at = 0; at < node.length; at++) chars.push([node, at]);
  let top = null;
  return chars.some(([node, at], index) => {
    const range = document.createRange();
    range.setStart(node, at);
    range.setEnd(node, at + 1);
    const rect = range.getClientRects()[0];
    if (!rect || !rect.width) return false;
    const moved = top !== null && rect.top > top + 4;
    top = rect.top;
    if (!moved) return false;
    const before = chars[index - 1] ? chars[index - 1][0].data[chars[index - 1][1]] : " ";
    return !/[\/\s]/.test(before) && !/\s/.test(node.data[at]);
  });
}));

const server = await serve();
const browser = await launch();
let failed = 0;
// 1280 with the piece open is where titles were squeezed (PRO-361): the panel gives way first.
const sizes = [{ width: 1440, height: 900 }, { width: 1280, height: 800 }, { width: 1000, height: 700 }];
const configs = shots
  ? ["dark", "light"].flatMap((mode) => sizes.map((size) => ({ mode, size })))
  : [
      { mode: "dark", size: sizes[0] },
      { mode: "light", size: sizes[1] },
      { mode: "dark", size: sizes[2] },
    ];
try {
  for (const [configIndex, { mode, size }] of configs.entries()) {
      const at = `${mode}, ${size.width}px`;
      const start = async (scene, enabled = true) => {
        const page = await open(browser, server.url, { cloud: false, localProjects: 1, localSession: true }, size, { extra: `(${setup})(${JSON.stringify({ mode, scene, enabled })});` });
        const errors = [];
        page.on("pageerror", (error) => errors.push(error.message));
        await openConversation(page, GOAL);
        return { page, errors };
      };
      const shot = async (page, name) => { if (shots) await page.screenshot({ path: join(shots, `orchestration-${name}-${mode}-${size.width}.png`) }); };

      // A plan waiting for approval (design 18.02).
      {
        const { page, errors } = await start("approval");
        const strip = page.getByTestId("run-strip");
        await strip.waitFor();
        const flagged = await strip.getByRole("status", { name: "A plan waits for your approval" }).count();
        const chatFirst = (await page.getByTestId("run-view").count()) === 0;
        // The title bar names the keys that open the Run view (18.01), and they open it (PRO-362): ⇧⌘O, as ⇧⌘R is Automations.
        const hint = await page.getByTestId("run-view-hint").textContent();
        await page.keyboard.press("Meta+Shift+O");
        const view = page.getByTestId("run-view");
        await view.getByRole("list", { name: "Plan" }).waitFor();
        const opened = (await view.count()) === 1;
        const layout = await layoutOf(view);
        const detail = page.getByTestId("piece-detail");
        const pick = (id) => view.locator(`li[data-piece="${id}"] button`).first().click();
        await pick("session");
        const brief = await detail.textContent();
        await shot(page, "approval");
        await pick("docs");
        const untrusted = await detail.textContent();
        const warned = await view.locator('[data-piece="docs"]').getByRole("note").first().textContent();
        await pick("session");
        await detail.waitFor();
        const approvalColumn = await columnOf(page);
        const summary = await view.getByRole("region", { name: "Plan summary" }).textContent();
        const solid = await view.locator("button.bg-accent, button.bg-primary").allTextContents();
        const commandsWhole = !(await breaksMidWord(detail.getByTestId("done-checks").locator("code")));
        const checks = {
          // What someone who approves needs to know, each in a line: cost, limits, files, permissions, checks.
          "the plan says what it costs, may use, touches, may do and is checked with": ["CostAbout $3.15–5.15 at API prices, not billed on your subscription. 1 of 6 pieces has no estimate.", "LimitsUses at most 25% of a subscription window, and pauses when a window is 85% full. Up to 4 agents at once.", "Changessrc-tauri/src/store/settings/", "No two pieces change the same file.", "agents are not asked before they edit or run a command. None of them can push, merge or deploy.", "Piece 6: reads outside text and is never asked before it acts."].every((said) => summary.includes(said)),
          "one solid button on the page: Approve and start": solid.join() === "Approve and start",
          "the brief's done-when commands wrap only between words and after a slash": commandsWhole,
          "the open piece is the window's full-height 420px right column where there is room, else under its row": size.width < 1200 ? !approvalColumn.inColumn : inColumn(approvalColumn) && approvalColumn.heading === "3Move session code to the store",
          "the session opens on its chat, and the Run tab says a plan waits": chatFirst && flagged === 1,
          "the title bar shows ⇧⌘O run, and ⇧⌘O opens the Run view": hint === "⇧⌘Orun" && opened,
          // Model and effort are one pill (18.02): the tier's dot, the model, the effort.
          "each piece's model and effort is one pill, marked with its tier's dot": (await view.getByTestId("piece-model-pill").count()) === 6 && (await view.locator('[data-piece="store"] [data-testid="piece-model-pill"] .rounded-full').count()) === 1,
          "the plan is headed as waiting, with its goal and that nothing starts yet": (await view.getByTestId("run-state").textContent()) === "Waiting for your approval" && (await view.getByRole("heading", { level: 1 }).textContent()) === GOAL && (await view.getByTestId("run-subtitle").textContent()) === "6 pieces, each done by its own agent on its own branch. Nothing starts until you approve.",
          "Discard, Edit plan and Approve and start are offered": (await view.getByRole("button", { name: "Discard", exact: true }).count()) === 1 && (await view.getByRole("button", { name: "Edit plan", exact: true }).count()) === 1 && (await view.getByRole("button", { name: "Approve and start", exact: true }).count()) === 1,
          // A long title wraps rather than being cut short (PRO-361): a row is as tall as its title needs, never more than three lines.
          "six pieces, each on one row, with what it waits for in words": layout.rows.length === 6 && layout.rows.every((row) => row.piece === "session" || row.height <= 112) && layout.rows[5].text.includes("After 3, 4 and 5"),
          "a piece that reads outside text says so, in its row and in its brief": warned === "Reads outside text and is never asked before it acts" && untrusted.includes("It reads text from outside the repository and is asked nothing before it acts."),
          "a piece's brief states its goal, files, checks and notes": ["GoalEvery settings read in the session code goes through the typed store.", "WhyPiece 6 documents the keys", "src-tauri/src/session.rs", "Leave alonethe store itself, pipeline and CLI code.", "The 17 call sites listed by piece 1 for these files.", "docs/SETTINGS.md", "cargo t session", "! rg -q 'settings::get' src-tauri/src/session.rs src-tauri/src/session_ops.rs"].every((said) => brief.includes(said)),
          "a piece checked by review alone says so, with its reason and its vote": untrusted.includes("No command can prove it, so a reviewer reads it. Prose: nothing to run.") && untrusted.includes("No key's meaning changed in the rewrite., say 2 of 3 reviewers"),
          "nothing scrolls sideways, leaves the view or overlaps": !layout.scrolls && layout.outside === 0 && !layout.overlaps,
          "no text is smaller than 10.5px": layout.smallest >= 10.5,
        };
        // Edit: a model changed where it is read is saved as the plan, with every other piece as it was.
        await view.getByRole("button", { name: "Model and effort of Typed store module and migration", exact: true }).click();
        await page.getByRole("group", { name: "Model of Typed store module and migration", exact: true }).getByRole("menuitemradio", { name: /^Sonnet 5\.5( latest)?$/ }).click();
        await page.waitForFunction(() => window.__RUNS__.calls.some((call) => call.name === "updatePlan"));
        let calls = await page.evaluate(() => window.__RUNS__.calls);
        checks["changing a piece's model saves the whole plan with that one change"] = calls[0].args.id === "01a1cabc-2fa5-7380-8770-af2097ca9149" && calls[0].args.plan.pieces.length === 6 && calls[0].args.plan.pieces[1].model === "sonnet" && calls[0].args.plan.pieces[1].effort === "medium" && calls[0].args.plan.pieces[2].goal === "Every settings read in the session code goes through the typed store.";
        // A refused edit names its piece and changes nothing.
        await pick("cli");
        await detail.getByRole("button", { name: "Edit piece", exact: true }).click();
        const form = detail.getByRole("form", { name: "Edit Move CLI code to the store" });
        await form.getByLabel("Done when these commands pass").fill("");
        await form.getByRole("button", { name: "Save piece", exact: true }).click();
        await view.getByRole("alert").waitFor();
        checks["an edit the engine refuses is shown with its reason, and the brief stays open"] = (await view.getByRole("alert").textContent()).includes("Piece cli has no command done-check.") && (await form.count()) === 1;
        await shot(page, "approval-edit");
        await form.getByLabel("Done when these commands pass").fill("cargo t control\ncargo clippy -- -D warnings");
        await form.getByLabel("Done when a reviewer confirms").fill("No public name changed.");
        await form.getByRole("button", { name: "Save piece", exact: true }).click();
        await form.waitFor({ state: "detached" });
        checks["a saved brief is the piece's new brief: its commands and its review point, each by its kind"] = JSON.stringify(await detail.getByTestId("done-checks").getByRole("listitem").allTextContents()) === JSON.stringify(["cargo t control", "cargo clippy -- -D warnings", "No public name changed."]) && (await detail.getByTestId("done-checks").getByLabel("Command").count()) === 2 && (await detail.getByTestId("done-checks").getByLabel("Review").count()) === 1;
        // Remove a piece: the others no longer wait on it.
        await detail.getByRole("button", { name: "Remove piece", exact: true }).click();
        await page.waitForFunction(() => document.querySelectorAll('[data-testid="run-view"] li[data-piece]').length === 5);
        calls = await page.evaluate(() => window.__RUNS__.calls);
        checks["removing a piece saves the plan without it and without the dependencies on it"] = calls.at(-1).args.plan.pieces.map((piece) => piece.id).join() === "map,store,session,pipeline,docs" && calls.at(-1).args.plan.pieces.at(-1).dependsOn.join() === "session,pipeline";
        // Approve: the first piece's worker starts, and the view becomes the run's.
        await view.getByRole("button", { name: "Approve and start", exact: true }).click();
        await view.getByRole("list", { name: "Pieces" }).waitFor();
        const after = await layoutOf(view);
        calls = await page.evaluate(() => window.__RUNS__.calls);
        checks["Approve and start approves this run once, and the pieces show their states"] = calls.filter((call) => call.name === "approve").length === 1 && calls.at(-1).args.id === "01a1cabc-2fa5-7380-8770-af2097ca9149" && (await view.getByTestId("run-state").textContent()) === "Working" && after.rows[0].state === "running" && after.rows[1].state === "queued";
        checks["no browser errors"] = errors.length === 0;
        failed += report(`plan waiting, ${at}`, checks, { layout, errors, calls });
        await page.close();
      }

      // A planned run in a project that asks for no approval (PRO-365): the person starts it here.
      if (shots || configIndex < 2) {
        const { page, errors } = await start("planned");
        await page.getByTestId("run-strip").getByRole("tab", { name: /^Run/ }).click();
        const view = page.getByTestId("run-view");
        await view.getByRole("list", { name: "Plan" }).waitFor();
        const layout = await layoutOf(view);
        const button = (name) => view.getByRole("button", { name, exact: true });
        const startRun = button("Start run");
        await shot(page, "planned");
        const checks = {
          "the plan is ready to start, and says the person or the main agent starts it": (await view.getByTestId("run-state").textContent()) === "Ready to start" && (await view.getByTestId("run-subtitle").textContent()) === "6 pieces, each done by its own agent on its own branch. This repository starts runs without asking: start it here, or the main agent does.",
          "Edit plan, Discard and Start run are offered, and no approval": (await button("Edit plan").count()) === 1 && (await button("Discard").count()) === 1 && (await startRun.count()) === 1 && (await button("Approve and start").count()) === 0 && (await button("Stop run").count()) === 0,
          "Start run is the accent button, as Approve and start is": ((await startRun.getAttribute("class")) ?? "").includes("bg-accent"),
          "the window warning shows, and Start run is still enabled": (await view.getByRole("region", { name: "Plan summary" }).getByRole("alert").textContent()).includes("This run may use up to 25 points, but it stops at 85%") && !(await startRun.isDisabled()),
          "nothing scrolls sideways, leaves the view or overlaps": !layout.scrolls && layout.outside === 0 && !layout.overlaps,
        };
        // Lower the points, then start: the limit is saved before the start, and the start is the person's.
        // The run's own limits unfold under the line that says them.
        await view.getByTestId("plan-limits").getByRole("button", { name: "Change limits" }).click();
        const points = view.getByRole("spinbutton", { name: "Share of a usage window this run may use" });
        await points.fill("10");
        await points.press("Enter");
        await page.waitForFunction(() => window.__RUNS__.calls.some((call) => call.name === "setLimits"));
        await startRun.click();
        await view.getByRole("list", { name: "Pieces" }).waitFor();
        const calls = await page.evaluate(() => window.__RUNS__.calls);
        await shot(page, "planned-started");
        checks["the changed points are saved, then the run is started once"] = JSON.stringify(calls.map((call) => call.name)) === JSON.stringify(["setLimits", "start"]) && calls[0].args.limits.points === 10;
        checks["the started run says the person started it"] = (await view.getByTestId("run-subtitle").textContent()) === "0 of 6 done, 1 under way, 5 waiting. You started it just now." && (await view.locator('[data-piece="map"]').getAttribute("data-piece-state")) === "running";
        checks["no browser errors"] = errors.length === 0;
        failed += report(`planned run, ${at}`, checks, { layout, errors, calls });
        await page.close();
      }

      // A run with workers (design 18.01, as far as this ticket goes).
      {
        const { page, errors } = await start("running");
        await page.getByTestId("run-strip").getByRole("tab", { name: /^Run/ }).click();
        const view = page.getByTestId("run-view");
        await view.getByRole("list", { name: "Pieces" }).waitFor();
        await view.locator('[data-piece="store"] button').first().click();
        const layout = await layoutOf(view);
        const panel = page.getByTestId("piece-detail");
        const detail = await panel.textContent();
        const column = await columnOf(page);
        const panelLayout = await layoutOf(panel);
        const pathsWhole = !(await breaksMidWord(panel.getByTestId("piece-changed").locator("li > span:first-child")));
        const pathLines = await panel.getByTestId("piece-changed").getByRole("listitem").evaluateAll((items) => items.map((item) => Math.round(item.getBoundingClientRect().height)));
        await shot(page, "running");
        const states = layout.rows.map((row) => row.state).join();
        const gatesOf = () => panel.locator("[data-gate]").evaluateAll((items) => items.map((item) => `${item.dataset.gate}:${item.dataset.gateState}`).join());
        const rowReport = (id) => view.locator(`[data-piece="${id}"]`).getByTestId("piece-report").textContent();
        // A done piece: every gate it went through, the done-check as TerminalX ran it, and the verifier that read it.
        const accepted = { gates: await gatesOf(), check: await panel.getByTestId("done-check").textContent(), review: await panel.getByTestId("piece-review").textContent(), mark: await panel.getByRole("button", { name: /^Checks/ }).textContent() };
        // A piece being checked: what it waits on, and the verifier reading it.
        await view.locator('[data-piece="pipeline"] button').first().click();
        await panel.getByTestId("piece-review").waitFor();
        const verifying = { gates: await gatesOf(), review: await panel.getByTestId("piece-review").textContent(), text: await panel.textContent(), layout: await layoutOf(view) };
        await shot(page, "verifying");
        // A piece on its second try: why the first went back.
        await view.locator('[data-piece="cli"] button').first().click();
        await panel.getByTestId("done-check").waitFor();
        const retried = { title: await panel.textContent(), gates: await gatesOf(), check: await panel.getByTestId("done-check").textContent(), layout: await layoutOf(view) };
        await shot(page, "retry");
        await view.locator('[data-piece="store"] button').first().click();
        const checks = {
          "the Run tab carries no waiting mark": (await page.getByTestId("run-strip").getByRole("status").count()) === 0,
          "the run says how many pieces are done and that the plan was approved": (await view.getByTestId("run-subtitle").textContent()) === "2 of 6 done, 3 under way, 1 waiting. You approved it 14m ago.",
          "each piece shows where it stands: one being checked is verifying, not done": states === "done,done,running,verifying,running,queued",
          "a row says what a piece being checked waits on, and that a reviewer passed one": (await rowReport("pipeline")) === "A reviewer is reading it" && (await rowReport("store")) === "Store added, 14 tests pass. Unknown keys are kept on save. A reviewer passed it.",
          "a done piece shows the checks it passed and its command as it ran": accepted.gates === "report:passed,scope:passed,branch:passed,commands:passed,review:passed" && accepted.check === "cargo t store::settingsPassed in 38s" && accepted.mark === "ChecksAll passed, read by a reviewer",
          "the reviewer that read it shows why it was asked, its answer and what it used": ["The plan asks for a review of this piece.", "Passed it", "Sonnet 5.5 Medium", "6.4k tokens"].every((said) => accepted.review.includes(said)),
          "a piece being checked shows its checks passed and its reviewer reading": verifying.gates === "report:passed,scope:passed,branch:passed,commands:passed,review:running" && ["The change touches a security area: authorization.", "Reading"].every((said) => verifying.review.includes(said)) && verifying.text.includes("A reviewer is reading it. Pieces that depend on it start once it has passed."),
          "a piece on its second try shows the check that sent the first back": retried.title.includes("Checks of try 1") && retried.gates === "report:passed,scope:passed,branch:passed,commands:failed,review:skipped" && retried.check.includes("cargo t controlFailed, exit code 101") && retried.check.includes("test result: FAILED. 10 passed; 2 failed"),
          "the checks fit their panel at every size": [verifying.layout, retried.layout].every((seen) => !seen.scrolls && seen.outside === 0 && !seen.overlaps && seen.smallest >= 10.5),
          "a done piece shows its result, its branch and a way to its session": detail.includes("ResultAdded a typed settings store") && detail.includes("raccoon/store-piece") && detail.includes("4c1e9a7") && (await page.getByTestId("piece-detail").getByRole("button", { name: "Open session", exact: true }).count()) === 1,
          "a done piece shows what it changed and what it is unsure of, and no empty heading": ["Changed 3 filessrc-tauri/src/store/settings/mod.rs+212", "src-tauri/src/store/mod.rs+3−1", "Not sure aboutWhether the Windows settings path"].every((said) => detail.includes(said)) && !detail.includes("Could not read") && !detail.includes("Not done"),
          "it offers the session and the diff, and says what it cost and used": (await panel.getByRole("button", { name: "View diff", exact: true }).count()) === 1 && (await panel.getByTestId("piece-detail-cost").textContent()) === "$1.82, 41k tokens written",
          "a segment a piece, by where it stands": (await view.getByTestId("run-progress").locator("[data-segment]").evaluateAll((items) => items.map((item) => item.dataset.segment).join())) === "settled,settled,working,working,working,waiting",
          "Merge is not there until every piece is done": (await view.getByTestId("run-merge").count()) === 0,
          // PRO-383 (18.01): the subscription's points lead, the window under them, the dollars last.
          "what the run used is said in a line: the window first, then the dollars": (await view.getByTestId("run-points").textContent()) === "Used 9% of your Claude 5h window, of 25% allowed." && (await view.getByTestId("run-window").textContent()).startsWith("The window is 41% full and resets at") && (await view.getByTestId("run-spend").textContent()) === "That is $4.13 at API prices, not billed.",
          "the open piece is the window's full-height 420px right column where there is room, its header the title alone": (size.width < 1200 ? !column.inColumn : inColumn(column)) && (size.width < 1200 || column.heading === "2Typed store module and migration"),
          "at 1440 every piece title of the design's length fits one line": size.width < 1440 || layout.rows.slice(0, 5).every((row) => row.height <= 60),
          "changed files keep each name whole, each on one line where it fits": pathsWhole && (size.width < 1200 || pathLines.every((height) => height <= 20)),
          "the panel itself does not scroll sideways or overlap": !panelLayout.scrolls && !panelLayout.overlaps,
          "no piece title is cut short": (await view.getByTestId("piece-title").evaluateAll((items) => items.every((item) => item.scrollWidth <= item.clientWidth + 1 && !getComputedStyle(item).textOverflow.includes("ellipsis")))),
          "the plan can no longer be edited or approved": (await view.getByRole("button", { name: "Approve and start" }).count()) === 0 && (await view.getByRole("button", { name: "Edit plan" }).count()) === 0 && (await view.getByRole("combobox").count()) === 0,
          "nothing scrolls sideways, leaves the view or overlaps": !layout.scrolls && layout.outside === 0 && !layout.overlaps,
        };
        // A worker's turn ends: the runtime announces the run, and the row follows without a reload.
        await page.evaluate(() => { const { state, announce } = window.__RUNS__; state.run = { ...state.run, pieces: state.run.pieces.map((piece) => (piece.id === "session" ? { ...piece, state: "done", note: "17 call sites moved." } : piece)) }; announce(); });
        await page.waitForFunction(() => document.querySelector('[data-piece="session"]').dataset.pieceState === "done");
        checks["a piece follows its worker as the runtime announces it"] = (await view.getByTestId("run-subtitle").textContent()).startsWith("3 of 6 done");
        await view.getByRole("button", { name: "Stop run", exact: true }).click();
        const stopConfirm = page.getByRole("alertdialog", { name: "Stop this run?" });
        await stopConfirm.waitFor();
        await stopConfirm.getByRole("button", { name: "Stop run", exact: true }).click();
        await stopConfirm.waitFor({ state: "detached" });
        await page.waitForFunction(() => document.querySelector('[data-testid="run-view"]').dataset.runState === "stopped");
        const stopped = await layoutOf(view);
        checks["Stop run stops this run: what was done stays done, the rest is stopped, and it says who stopped it"] = stopped.rows.map((row) => row.state).join() === "done,done,done,stopped,stopped,stopped" && (await view.getByRole("status").filter({ hasText: "A person stopped the run." }).count()) === 1 && (await view.getByRole("button", { name: "Stop run" }).count()) === 0;
        checks["no browser errors"] = errors.length === 0;
        failed += report(`run with workers, ${at}`, checks, { layout, errors });
        await page.close();
      }

      // A piece blocked after three tries (design 18.03): the tries, what each cost, and what the check printed.
      {
        const { page, errors } = await start("blocked");
        await page.getByTestId("run-strip").getByRole("tab", { name: /^Run/ }).click();
        const view = page.getByTestId("run-view");
        await view.getByRole("list", { name: "Pieces" }).waitFor();
        await view.locator('[data-piece="cli"] button').first().click();
        const detail = page.getByTestId("piece-detail");
        const tries = detail.getByRole("list", { name: "Tries" }).getByRole("listitem");
        // The tries are one press away: what stops the piece comes first.
        await detail.getByRole("button", { name: "Tries 3" }).click();
        await tries.nth(2).waitFor();
        const layout = await layoutOf(view);
        await shot(page, "blocked");
        const said = await tries.allTextContents();
        const docsRow = view.locator('li[data-piece="docs"]');
        const blockedColumn = await columnOf(page);
        const needs = await view.getByTestId("run-needs").getByRole("listitem").allTextContents();
        const text = await detail.textContent();
        const cost = (id) => view.locator(`li[data-piece="${id}"]`).getByTestId("piece-cost").textContent();
        const checks = {
          // PRO-383 (18.03): a piece held by a stuck one waits for that one alone.
          "the piece held by the stuck one is Waiting and waits for it alone, never a done piece": (await docsRow.getAttribute("data-shown-state")) === "waiting" && (await docsRow.textContent()).includes("After 5") && (await docsRow.textContent()).includes("Waiting"),
          "the stuck piece's panel is the right column where there is room": size.width < 1200 ? !blockedColumn.inColumn : inColumn(blockedColumn),
          "what waits on the person comes first: the piece, its cause and the one thing to try": needs.length === 1 && needs[0] === "5. Move CLI code to the storecargo t control failed with exit code 101 after 3 tries. The fix is in mod.rs, which belongs to piece 2. Piece 6 waits for it.Give to main agent",
          "the run says it needs the person, not that it works or failed (18.03)": (await view.getByTestId("run-state").textContent()) === "Needs you" && (await view.getByTestId("run-subtitle").textContent()).startsWith("4 of 6 done, 1 stuck, 1 waiting."),
          "Stop run is offered, and Merge is not there yet": (await view.getByRole("button", { name: "Stop run", exact: true }).count()) === 1 && (await view.getByTestId("run-merge").count()) === 0,
          "the panel opens on what stops it, its agent's last words and the file outside it": text.indexOf("What stops it") < text.indexOf("What its agent saysThe default mode now comes from the store") && text.includes("The fix is in mod.rs, which belongs to piece 2."),
          "the four ways on are offered": (await detail.getByTestId("blocked-actions").getByRole("button").allTextContents()).join("|") === "Give to main agent|Allow more files and retry|Send it a note|Skip piece",
          "four pieces are done, one is stuck and one waits": layout.rows.map((row) => row.state).join() === "done,done,done,done,blocked,queued",
          "a row sums what every try of its piece cost": (await cost("cli")) === "$3.71" && (await cost("pipeline")) === "$0.97",
          "the run sums what its agents cost": (await view.getByTestId("run-spend").textContent()).includes("$7.42"),
          "the piece says it used all its tries": (await detail.getByTestId("piece-tries-used").textContent()) === "3 of 3 tries used",
          "each try shows its model, effort, cost and why it was made, in order": said.length === 3
            && ["Sonnet 5.5 Medium", "$0.61", "First try", "Check failed: cargo t control"].every((words) => said[0].includes(words))
            && ["Sonnet 5.5 High", "$0.92", "Tried again with more effort, told what failed"].every((words) => said[1].includes(words))
            && ["Opus 5.5 Medium", "$2.18", "Tried again on a stronger model"].every((words) => said[2].includes(words)),
          "the failed command shows its exit code and the end of what it printed": await (async () => { const check = await detail.getByTestId("done-check").textContent(); return check.startsWith("cargo t controlFailed, exit code 101") && check.includes("test control::tests::create_reads_default_mode ... FAILED") && check.includes('left: Some("manual")  right: Some("auto")') && check.includes("control.rs:1184"); })(),
          "the checks before the command passed, and no model was asked after it failed": (await detail.locator("[data-gate]").evaluateAll((items) => items.map((item) => `${item.dataset.gate}:${item.dataset.gateState}`).join())) === "report:passed,scope:passed,branch:passed,commands:failed,review:skipped" && (await detail.getByTestId("piece-review").count()) === 0,
          "every try can be opened": (await detail.getByTestId("piece-tries").getByRole("button", { name: "Open session", exact: true }).count()) === 3,
          "nothing scrolls sideways, leaves the view or overlaps": !layout.scrolls && layout.outside === 0 && !layout.overlaps,
          "no text is smaller than 10.5px": layout.smallest >= 10.5,
          "no browser errors": errors.length === 0,
        };
        // Skip piece: it says what goes with it, and the run goes on to its merge without them.
        await detail.getByRole("button", { name: "Skip piece", exact: true }).click();
        const confirm = await detail.getByRole("group", { name: "Skip piece" }).textContent();
        await detail.getByRole("group", { name: "Skip piece" }).getByRole("button", { name: "Skip", exact: true }).click();
        // Every other piece is done: the run goes on to its merge, where both are listed as skipped.
        await page.waitForFunction(() => { const row = document.querySelector('[data-piece="cli"]'); return row?.dataset.pieceState === "skipped" || row?.dataset.mergeState === "skipped"; });
        checks["Skip piece says what goes with it and leaves both out"] = confirm.includes("Skip piece 5, and piece 6 with it, which depends on it?") && JSON.stringify(await page.evaluate(() => window.__RUNS__.calls.filter((call) => call.name === "skip").map((call) => call.args))) === JSON.stringify([{ id: "01a1cabc-2fa5-7380-8770-af2097ca9149", piece: "cli" }]) && (await view.locator('[data-piece="docs"]').getAttribute("data-piece-state")) === "skipped" && (await view.getByTestId("run-subtitle").textContent()) === "Every piece passed its checks. 4 pieces are ready to merge into this session's branch.";
        failed += report(`piece blocked after three tries, ${at}`, checks, { layout, errors, said, needs });
        await page.close();
      }

      // A merge stopped on a conflict (design 18.04): the branches in merge order, and the conflict with its three ways out.
      {
        const { page, errors } = await start("merging");
        await page.getByTestId("run-strip").getByRole("tab", { name: /^Run/ }).click();
        const view = page.getByTestId("run-view");
        const table = view.getByRole("list", { name: "Merge" });
        await table.waitFor();
        await view.locator('[data-piece="cli"] button').first().click();
        const detail = page.getByTestId("piece-detail");
        const panel = detail.getByTestId("merge-panel");
        await panel.waitFor();
        const layout = await layoutOf(view);
        await shot(page, "merge-conflict");
        const wide = size.width >= 1200;
        const rows = await table.locator("li[data-piece]").evaluateAll((items) => items.map((item) => `${item.dataset.piece}:${item.dataset.mergeState}`).join());
        const row = (id) => view.locator(`li[data-piece="${id}"]`);
        const cli = await row("cli").textContent();
        const said = await panel.textContent();
        const mergeColumn = await columnOf(page);
        const footer = await detail.locator("footer button").evaluateAll((items) => new Set(items.map((item) => Math.round(item.getBoundingClientRect().top))).size);
        const excerptLines = await panel.getByTestId("conflict-excerpt").locator("pre > div").evaluateAll((items) => items.every((item) => item.getBoundingClientRect().height <= 20));
        const checks = {
          // PRO-383 (18.04): the full-height column, its three ways out on one row, each excerpt line whole.
          "the conflict's panel is the right column where there is room, its three ways out on one row": size.width < 1200 ? !mergeColumn.inColumn : inColumn(mergeColumn) && footer === 1,
          "each line of the conflict excerpt stays one line": excerptLines,
          "the run says it needs the person, how far the merge is and what stopped it": (await view.getByTestId("run-state").textContent()) === "Needs you" && (await view.getByTestId("run-subtitle").textContent()) === "3 of 5 pieces are merged, piece 5 conflicts.",
          "it says where the pieces go, with what check, and that nothing is pushed": (await view.getByTestId("merge-strip").textContent()) === "Merged one after the other into settings-typed-store. After each, cargo t && pnpm test must pass, or that merge is undone. Nothing is pushed.",
          "a row a branch, in merge order: three in, the conflict, and the piece that waits for it": rows === "store:merged,session:merged,pipeline:merged,cli:conflict,docs:waiting",
          "a merged row says so and how its check went": (await row("store").textContent()).includes("Merged") && (!wide || (await row("store").getByTestId("merge-check").textContent()) === "Check passed in 2m 11s"),
          "the conflict's row says what it conflicts with": cli.includes("Conflict") && cli.includes("2 files conflict with piece 3"),
          "the piece behind it says what it waits for": (await row("docs").getByTestId("merge-note").textContent()) === "After 5",
          "what had nothing to merge, and where the branch was left, is said under the list": (await view.getByTestId("run-footnote").textContent()) === "Piece 1 only read, so it has nothing to merge. Your branch is at e77a120, as it was before this merge was tried.",
          "the conflict names the piece it is with, its files and how much of each": said.includes("It changes the same lines as piece 3, which is already merged. Nothing was merged.") && (await panel.getByRole("list", { name: "Conflicting files" }).getByRole("listitem").allTextContents()).join("|") === "src-tauri/src/control.rs2 places|src-tauri/src/session_ops.rs1 place",
          "both sides of the first conflicting place are shown": await (async () => { const excerpt = await panel.getByTestId("conflict-excerpt").textContent(); return excerpt.startsWith("control.rs, line 1184") && excerpt.includes("let mode = store.session().default_mode();") && excerpt.includes("let mode = store.cli().default_mode(project);"); })(),
          "why it happened comes from the plan and the merges": said.includes("session_ops.rs is listed under piece 3 only, but piece 5 changed it too."),
          "the three choices are offered, and there is no Continue merge until one is taken (18.04)": (await detail.getByRole("button", { name: "Send back to fix" }).count()) === 1 && (await detail.getByRole("button", { name: "Give to main agent" }).count()) === 1 && (await detail.getByRole("button", { name: "Skip", exact: true }).count()) === 1 && (await view.getByTestId("run-merge").count()) === 0,
          "the conflicted piece is not counted done": (await view.getByTestId("run-progress").locator("[data-segment]").evaluateAll((items) => items.map((item) => item.dataset.segment).join())) === "settled,settled,settled,settled,needsYou,settled",
          "nothing scrolls sideways, leaves the view or overlaps": !layout.scrolls && layout.outside === 0 && !layout.overlaps,
          "no text is smaller than 10.5px": layout.smallest >= 10.5,
        };
        // Skip leaves the piece out; sending it back gives it to its worker and the run is running again.
        await detail.getByRole("button", { name: "Skip", exact: true }).click();
        await view.locator('[data-piece="cli"][data-merge-state="skipped"]').waitFor();
        checks["Skip asks for a merge without the piece"] = JSON.stringify(await page.evaluate(() => window.__RUNS__.calls.filter((call) => call.name === "merge").map((call) => call.args.skip))) === '[["cli"]]';
        await shot(page, "merge-skipped");
        checks["no browser errors"] = errors.length === 0;
        failed += report(`merge stopped on a conflict, ${at}`, checks, { layout, errors, rows, cli, said });
        await page.close();
      }

      // A session with no run (design 18.08). It looks like any other session (#1404): no Run strip and no run
      // pill, until Go → Run View opens the page that says how to start one.
      if (shots || configIndex < 2) {
        const { page, errors } = await start("none");
        const strip = page.getByTestId("run-strip");
        const plain = (await strip.count()) === 0 && (await page.getByTestId("run-pill").count()) === 0;
        // The keys do nothing until the session's run has been read (there is none): press until they take.
        for (let tries = 0; tries < 40 && (await strip.count()) === 0; tries++) {
          await page.keyboard.press("Meta+Shift+O");
          await page.waitForTimeout(100);
        }
        await strip.getByRole("tab", { name: /^Run/, selected: true }).waitFor();
        const view = page.getByTestId("run-view");
        await view.getByText("Split this work between agents", { exact: true }).waitFor();
        await page.waitForFunction(() => document.querySelector('[data-testid="run-limits"]').textContent.includes("8"));
        const layout = await layoutOf(view);
        await shot(page, "none");
        const checks = {
          "it says what a run is and offers both ways to start one": (await view.getByRole("button", { name: "Plan a run", exact: true }).count()) === 1 && (await view.getByRole("button", { name: "Use a plan file", exact: true }).count()) === 1,
          "it shows what this project allows, as the settings have it": (await view.getByTestId("run-limits").textContent()) === "StartsOnce you approve the planSizeUp to 8 pieces, 4 at onceLimit25% of a subscription window, $15.00 on the APIPermissionsFull access",
          "it says when to split and when not to": (await view.getByRole("list").getByRole("listitem").count()) === 4,
          "before the Run view is opened the session has no Run strip and no run pill": plain,
          "the title bar has no run pill with no run": (await page.getByTestId("run-pill").count()) === 0,
          "nothing scrolls sideways, leaves the view or overlaps": !layout.scrolls && layout.outside === 0 && !layout.overlaps,
        };
        await view.getByRole("button", { name: "Plan a run", exact: true }).click();
        await view.waitFor({ state: "detached" });
        const calls = await page.evaluate(() => window.__RUNS__.calls);
        checks["Plan a run asks the lead's own agent, once, and returns to its chat"] = calls.length === 1 && calls[0].name === "send" && calls[0].args.sessionId === "local-s1" && calls[0].args.tabId === "lt-pty" && calls[0].args.text.includes("terminalx runs create --from") && (await strip.count()) === 0;
        // The lead stores a plan: the Run tab says so without the view being open.
        await page.evaluate(() => { const { state, announce } = window.__RUNS__; state.run = { id: "run-2", lead: { sessionId: "local-s1" }, projectPath: "/repos/p0", goal: "A new plan", state: "awaitingApproval", budget: {}, workerMode: "bypassPermissions", created: new Date().toISOString(), modified: new Date().toISOString(), pieces: [] }; announce(); });
        await strip.getByRole("status", { name: "A plan waits for your approval" }).waitFor();
        checks["a plan the lead stores is flagged on the Run tab at once"] = true;
        checks["no browser errors"] = errors.length === 0;
        failed += report(`no run, ${at}`, checks, { layout, errors, calls });
        await page.close();
      }

      // Settings → Models → Orchestrator and a repository's own answers (design 18.05, as far as this ticket goes).
      {
        const { page, errors } = await start("none");
        const { settings } = await openSettingsSection(page, "Agents and models", { subTab: "Agent teams" });
        const tab = settings.getByTestId("orchestrator-settings");
        await page.waitForFunction(() => document.querySelector('[role="switch"][aria-label="Ask before a run starts"]')?.disabled === false);
        // The routing table names each tier by the model it runs on, once that is read.
        const routing = tab.getByRole("table", { name: "Routing table" });
        const cell = (name) => tab.getByRole("combobox", { name, exact: true });
        const chosen = (name) => cell(name).evaluate((select) => select.selectedOptions[0]?.textContent);
        await page.waitForFunction(() => document.querySelector('select[aria-label="Claude Code model for search"]')?.selectedOptions[0]?.textContent === "Haiku 5.5");
        // The menu's rows fade between colours: let the one just chosen finish.
        if (shots) await page.waitForTimeout(300);
        await shot(page, "settings");
        const table = {};
        for (const kind of ["search", "logs", "scoped-code", "review", "code", "refactor", "research", "verify"]) {
          table[kind] = [await chosen(`Claude Code model for ${kind}`), await chosen(`Claude Code effort for ${kind}`), await chosen(`Codex model for ${kind}`), await chosen(`Codex effort for ${kind}`)].join();
        }
        const routingLayout = await layoutOf(tab.getByTestId("routing-table"));
        const checks = {
          "the page states the three limits with their stored values": (await tab.getByRole("switch", { name: "Ask before a run starts" }).getAttribute("aria-checked")) === "true" && (await tab.getByRole("spinbutton", { name: "Pieces per run, at most" }).inputValue()) === "8" && (await tab.getByRole("combobox", { name: "Permission mode of agents" }).inputValue()) === "bypassPermissions",
          "the page says how results are checked, and over how many changed lines a verifier reads one": (await tab.getByRole("spinbutton", { name: "Changed lines a result is accepted at without a verifier, at most" }).inputValue()) === "400" && (await tab.textContent()).includes("None of that uses a model."),
          "the mode's row says what stays blocked in every mode": (await tab.getByText("Push, merge and deploy stay blocked by deny rules in every mode.", { exact: false }).count()) === 1,
          "the routing table has a row for each kind and a column for each agent": (await routing.locator("[role=row][data-kind]").count()) === 8 && (await routing.getByRole("columnheader", { name: "Claude Code" }).count()) === 1 && (await routing.getByRole("columnheader", { name: "Codex" }).count()) === 1,
          "each kind starts on its tier's model and effort, the same tiers for both agents": table.search === "Haiku 5.5,Default,GPT-6 Luna,Default" && table.logs === table.search
            && table["scoped-code"] === "Sonnet 5.5,Medium,GPT-6.1 Terra,Medium" && table.review === table["scoped-code"] && table.verify === table["scoped-code"]
            && table.code === "Opus 5.5,Medium,GPT-6.1 Sol,Medium" && table.refactor === "Fable 5.2,Medium,GPT-6 Astra,Medium" && table.research === table.refactor,
          "the table says rows name tiers, and offers no reset while nothing is changed": (await tab.getByText("Rows name a tier, so a new release of a model takes its place.", { exact: false }).count()) === 1 && (await tab.getByRole("button", { name: "Reset to defaults", exact: true }).isDisabled()),
          "the routing table names every model whole": (await cutModels(tab.getByTestId("routing-table"))).length === 0,
          "the routing table fits its page: nothing scrolls sideways, leaves it or overlaps": !routingLayout.scrolls && routingLayout.outside === 0 && !routingLayout.overlaps && routingLayout.smallest >= 10.5,
        };
        await tab.getByRole("switch", { name: "Ask before a run starts" }).click();
        await tab.getByRole("spinbutton", { name: "Pieces per run, at most" }).fill("12");
        await tab.getByRole("spinbutton", { name: "Pieces per run, at most" }).press("Enter");
        await tab.getByRole("combobox", { name: "Permission mode of agents" }).selectOption("acceptEdits");
        await page.waitForFunction(() => window.__RUNS__.calls.filter((call) => call.name === "setSettings").length === 3);
        // A limit that is not one is not saved.
        await tab.getByRole("spinbutton", { name: "Pieces per run, at most" }).fill("900");
        await tab.getByRole("spinbutton", { name: "Pieces per run, at most" }).press("Enter");
        let calls = await page.evaluate(() => window.__RUNS__.calls.filter((call) => call.name === "setSettings").map((call) => call.args));
        checks["each control saves its own setting, and a limit out of range is not saved"] = JSON.stringify(calls) === JSON.stringify([{ requireApproval: false }, { pieceLimit: 12 }, { workerMode: "acceptEdits" }]) && (await tab.getByRole("spinbutton", { name: "Pieces per run, at most" }).inputValue()) === "12";
        // A repository answers for itself, one setting at a time, and can follow the app again.
        await openSettingsSection(page, "local-0", { group: "Projects" });
        const own = settings.getByTestId("repository-orchestrator-settings");
        await own.waitFor();
        const defaults = await own.textContent();
        await own.getByRole("radio", { name: "On", exact: true }).click();
        await own.getByRole("combobox", { name: "Permission mode of agents in local-0" }).selectOption("manual");
        await page.waitForFunction(() => window.__RUNS__.calls.filter((call) => call.name === "setSettings").length === 5);
        await own.getByRole("radio", { name: /^Default/ }).click();
        await page.waitForFunction(() => window.__RUNS__.calls.filter((call) => call.name === "setSettings").length === 6);
        await shot(page, "settings-repository");
        calls = await page.evaluate(() => window.__RUNS__.calls.filter((call) => call.name === "setSettings").map((call) => call.args).slice(3));
        checks["a repository's rows show the defaults they follow"] = defaults.includes("Default (off)") && defaults.includes("Default (Accept edits)") && (await own.getByRole("spinbutton", { name: /^Pieces per run/ }).getAttribute("placeholder")) === "12";
        checks["a repository saves its own answers by its path, and null follows the app again"] = JSON.stringify(calls) === JSON.stringify([{ project: "/repos/p0", requireApproval: true }, { project: "/repos/p0", workerMode: "manual" }, { project: "/repos/p0", requireApproval: null }]);
        // The repository's routing rows follow the app until it names a tier of its own.
        const ownCell = (name) => own.getByRole("combobox", { name, exact: true });
        const follows = await ownCell("Claude Code model for code").evaluate((select) => select.selectedOptions[0]?.textContent);
        await ownCell("Claude Code model for code").selectOption("top");
        await page.waitForFunction(() => window.__RUNS__.calls.filter((call) => call.name === "setSettings").length === 7);
        await own.locator('[data-kind="verify"]').scrollIntoViewIfNeeded();
        const ownLayout = await layoutOf(own.getByTestId("routing-table"));
        const ownCut = await cutModels(own.getByTestId("routing-table"));
        if (ownCut.length) console.log(ownCut.join("\n"));
        checks["a repository's routing table names every model whole"] = ownCut.length === 0;
        checks["a repository's routing table fits its page"] = !ownLayout.scrolls && ownLayout.outside === 0 && !ownLayout.overlaps;
        await shot(page, "settings-repository-routing");
        await ownCell("Claude Code model for code").selectOption("");
        await page.waitForFunction(() => window.__RUNS__.calls.filter((call) => call.name === "setSettings").length === 8);
        checks["a repository's routing row shows the tier it follows, saves its own by path, and null follows again"] = follows === "Default (Opus 5.5)"
          && JSON.stringify(await page.evaluate(() => window.__RUNS__.calls.filter((call) => call.name === "setSettings").map((call) => call.args).slice(6))) === JSON.stringify([{ project: "/repos/p0", routing: { code: { claude: { tier: "top", effort: "medium" } } } }, { project: "/repos/p0", routing: { code: { claude: null } } }]);
        // Back in the app's own table: one cell saved for one agent, and Reset puts it back.
        await openSettingsSection(page, "Agents and models", { subTab: "Agent teams" });
        await page.waitForFunction(() => document.querySelector('[data-testid="orchestrator-settings"] select[aria-label="Claude Code model for search"]')?.selectedOptions[0]?.textContent === "Haiku 5.5");
        // The table shows what the backend answered, set after the call returns: the stub has the call before the page
        // has its answer. Reset to defaults is drawn from the same answer (it is offered while a row is changed), so the
        // table is read once it says the answer is in, not when the call is made (a busy Linux runner read it first).
        const reset = tab.getByRole("button", { name: "Reset to defaults", exact: true });
        await cell("Codex model for code").selectOption("mid");
        await page.waitForFunction(() => window.__RUNS__.calls.filter((call) => call.name === "setSettings").length === 9);
        await reset.waitFor();
        await page.waitForFunction((button) => !button.disabled, await reset.elementHandle());
        const moved = [await chosen("Codex model for code"), await chosen("Claude Code model for code")].join();
        await routing.locator('[data-kind="verify"]').scrollIntoViewIfNeeded();
        await shot(page, "settings-routing-changed");
        await reset.click();
        await page.waitForFunction(() => window.__RUNS__.calls.filter((call) => call.name === "setSettings").length === 10);
        await page.waitForFunction((button) => button.disabled, await reset.elementHandle());
        checks["a cell of the app's table saves that agent's column alone, and Reset to defaults puts every row back"] = moved === "GPT-6.1 Terra,Opus 5.5" && (await chosen("Codex model for code")) === "GPT-6.1 Sol"
          && JSON.stringify(await page.evaluate(() => window.__RUNS__.calls.filter((call) => call.name === "setSettings").map((call) => call.args).slice(8))) === JSON.stringify([{ routing: { code: { codex: { tier: "mid", effort: "medium" } } } }, { resetRouting: true }]);
        const layout = await layoutOf(settings.locator("section").first());
        checks["nothing scrolls sideways or overlaps"] = !layout.scrolls && !layout.overlaps;
        checks["no browser errors"] = errors.length === 0;
        failed += report(`settings, ${at}`, checks, { errors, calls });
        await page.close();
      }

      // Behind the switch: off, nothing of it shows, and the Experimental toggle itself is hidden until UX is redesigned.
      if (shots || configIndex === 0) {
        const { page, errors } = await start("approval", false);
        const checks = { "with the switch off a session has no Run tab": (await page.getByTestId("run-strip").count()) === 0 };
        const { settings } = await openSettingsSection(page, "Agents and models", { subTab: "Agent teams" });
        checks["and Settings lists no Runs"] = (await settings.locator('[data-search-page="orchestrator"]').count()) === 0;
        await page.keyboard.press("Meta+f");
        await settings.getByRole("combobox", { name: "Search settings" }).fill("orchestrator");
        checks["nor finds it by search"] = (await settings.getByRole("option", { name: /^Runs/ }).count()) === 0;
        checks["nor surfaces a hidden Orchestration runs switch in search"] = (await settings.getByRole("option", { name: /^Orchestration runs/ }).count()) === 0;
        await settings.getByRole("combobox", { name: "Search settings" }).fill("");
        await page.keyboard.press("Escape");
        await openSettingsSection(page, "General", { subTab: "Experimental" });
        await page.waitForFunction(() => document.querySelector('[role="switch"][aria-label="Native Codex"]')?.disabled === false);
        if (shots) await page.waitForTimeout(300);
        checks["the Orchestration runs switch is hidden in Settings → Experimental"] = (await settings.getByRole("switch", { name: "Orchestration runs" }).count()) === 0;
        await shot(page, "experimental");
        await page.evaluate(() => {
          window.__RUNS__.state.experimental = { ...window.__RUNS__.state.experimental, orchestratorRuns: true };
          window.__PW_STUB__.emit("experimental_settings_changed", window.__RUNS__.state.experimental);
        });
        await openSettingsSection(page, "Agents and models", { subTab: "Agent teams" });
        await settings.locator('[data-search-page="orchestrator"]').waitFor();
        checks["when enabled via runtime state, Runs is listed at once"] = true;
        await page.keyboard.press("Escape");
        await page.getByTestId("run-strip").waitFor();
        checks["and the session has its Run tab, flagged for the plan that waits"] = (await page.getByTestId("run-strip").getByRole("status", { name: "A plan waits for your approval" }).count()) === 1;
        checks["no browser errors"] = errors.length === 0;
        failed += report(`behind the switch, ${at}`, checks, { errors });
        await page.close();
      }
  }
} finally {
  await browser.close();
  server.close();
}
process.exit(failed ? 1 : 0);
