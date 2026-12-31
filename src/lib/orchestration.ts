import { useEffect, useSyncExternalStore } from "react";
import { listen } from "@tauri-apps/api/event";
import { orchestration } from "@/lib/api";
import type { AutoStep, Cap, GateResult, MergeState, PieceKind, PieceState, PieceTry, Route, RoutedAgent, RoutingRows, RoutingTable, Run, RunCheck, RunEstimate, RunGate, RunHold, RunLimits, RunPiece, RunPlan, RunRefusal, RunReview, RunState, RunVerification, RunWindowUse, Tier, TryOutcome, TryStep } from "@/types/orchestration";

/** The runs this window has heard of, by the session that leads each: a lead has one run to show, its newest. */
let runs: Record<string, Run | null> = {};
const listeners = new Set<() => void>();
const __subscribe_listeners = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
let booted = false;

function publish(next: Record<string, Run | null>) {
  runs = next;
  listeners.forEach((listener) => listener());
}

function upsert(run: Run) {
  const shown = runs[run.lead.sessionId];
  // An older run of the same lead does not replace the newer one on screen.
  if (shown && shown.id !== run.id && shown.created > run.created) return;
  publish({ ...runs, [run.lead.sessionId]: run });
}

async function read(sessionId: string) {
  try {
    const run = await orchestration.runForSession(sessionId);
    publish({ ...runs, [sessionId]: run ?? null });
  } catch {
    // Not read is not "has none": the view keeps what it had.
  }
}

function boot() {
  if (booted) return;
  booted = true;
  void listen<Run>("orchestration_run", (event) => upsert(event.payload)).catch(() => null);
  // What changed while the runtime was away was not announced: read again what is on screen.
  void listen("local_runtime_reattached", () => {
    if (everyRunRead) void readAll();
    for (const sessionId of Object.keys(runs)) void read(sessionId);
  }).catch(() => null);
}

/** The run `sessionId` leads: `undefined` until read, `null` when it leads none. */
export function useRun(sessionId: string | undefined, enabled = true): Run | null | undefined {
  const all = useSyncExternalStore(
    __subscribe_listeners,
    () => runs,
    () => runs,
  );
  useEffect(() => {
    if (!enabled || !sessionId) return;
    boot();
    void read(sessionId);
  }, [enabled, sessionId]);
  return enabled && sessionId ? all[sessionId] : undefined;
}

const NO_RUNS: Record<string, Run | null> = {};
let everyRunRead = false;
/** Whether every run was read since boot: with a read that failed, a plan may wait that nobody here knows of. */
export type RunsRead = "asking" | "read" | "failed";
let runsRead: RunsRead = "asking";
async function readAll() {
  try {
    const all = await orchestration.runs();
    runsRead = "read";
    // Newest per lead, as `upsert` keeps it; one read, one change for the listeners.
    const next = { ...runs };
    for (const run of all) {
      const shown = next[run.lead.sessionId];
      if (!shown || shown.id === run.id || shown.created <= run.created) next[run.lead.sessionId] = run;
    }
    publish(next);
  } catch {
    everyRunRead = false;
    runsRead = "failed";
    publish({ ...runs });
  }
}

/** How reading every run went: a reader that says "nothing waits" has to know that it looked. */
export function useRunsRead(): RunsRead {
  return useSyncExternalStore(__subscribe_listeners, () => runsRead, () => runsRead);
}

/** Read every run again, after a read that failed. */
export function readRunsAgain() {
  if (everyRunRead) return;
  everyRunRead = true;
  void readAll();
}

/**
 * Every run this window has heard of, by the session that leads it: what the
 * sidebar nests and marks leads by (PRO-281). Read once, then kept by the
 * runs' own events.
 */
export function useRunsByLead(enabled = true): Record<string, Run | null> {
  const all = useSyncExternalStore(
    __subscribe_listeners,
    () => runs,
    () => runs,
  );
  useEffect(() => {
    if (!enabled) return;
    boot();
    if (everyRunRead) return;
    everyRunRead = true;
    void readAll();
  }, [enabled]);
  return enabled ? all : NO_RUNS;
}

/** What an action returned: shown at once, ahead of the event that follows it. */
export function noteRun(run: Run) {
  upsert(run);
}

export function resetRunsForTests() {
  runViews = {};
  runs = {};
  booted = false;
  everyRunRead = false;
  runsRead = "asking";
  listeners.clear();
}

/** A refused action as the engine said it. It arrives as JSON inside the error's text
 * (the runtime's reply is a message); anything else is shown as it is. */
export function refusalOf(error: unknown): RunRefusal {
  const text = typeof error === "string" ? error : error instanceof Error ? error.message : String(error);
  const from = text.indexOf("{");
  if (from >= 0) {
    try {
      const parsed = JSON.parse(text.slice(from, text.lastIndexOf("}") + 1)) as Partial<RunRefusal>;
      if (typeof parsed.code === "string" && typeof parsed.message === "string") return parsed as RunRefusal;
    } catch {
      /* not a refusal's JSON */
    }
  }
  return { code: "error", message: text };
}

/** The plan a stored run came from, for Edit: what `orchestration_update_plan` takes back. */
export function planOf(run: Run): RunPlan {
  return {
    goal: run.goal,
    budget: run.budget,
    integrationCheck: run.integrationCheck,
    pieces: run.pieces.map((piece) => ({
      id: piece.id,
      title: piece.title,
      goal: piece.brief.goal,
      why: piece.brief.why,
      scope: piece.brief.scope,
      outOfScope: piece.brief.outOfScope,
      known: piece.brief.known,
      readFirst: piece.brief.readFirst,
      limits: piece.brief.limits,
      owns: piece.owns,
      dependsOn: piece.dependsOn,
      doneChecks: piece.doneChecks,
      reviewOnly: piece.reviewOnly,
      reviewOnlyReason: piece.reviewOnlyReason,
      kind: piece.kind,
      agent: piece.agent,
      // What its kind chose is not the plan's to name: left out, the routing table chooses again,
      // and a piece whose tier has no installed model keeps saying so.
      model: piece.modelByKind ? "" : piece.model,
      effort: piece.effortByKind ? undefined : piece.effort,
      permissionMode: piece.permissionMode,
      readsUntrusted: piece.readsUntrusted,
      estimate: piece.estimate,
    })),
  };
}

/** The plan without one piece, and without the other pieces' dependencies on it. */
export function withoutPiece(plan: RunPlan, id: string): RunPlan {
  return { ...plan, pieces: plan.pieces.filter((piece) => piece.id !== id).map((piece) => ({ ...piece, dependsOn: piece.dependsOn.filter((on) => on !== id) })) };
}

/** The mode a piece's worker runs in: the one it was started in, else the plan's, else the run's. */
export function pieceMode(run: Pick<Run, "workerMode">, piece: Pick<RunPiece, "permissionMode" | "startedMode">): string {
  return piece.startedMode ?? piece.permissionMode ?? run.workerMode;
}

/** How much a mode lets an agent do unasked, least first (`plan::allows` in the engine). */
const ALLOWS = ["plan", "manual", "acceptEdits", "auto", "bypassPermissions"];
/** Whether a piece asks for more than the run's own mode: what the person approving is shown. */
export function raisesMode(run: Pick<Run, "workerMode">, piece: Pick<RunPiece, "permissionMode">): boolean {
  return !!piece.permissionMode && ALLOWS.indexOf(piece.permissionMode) > ALLOWS.indexOf(run.workerMode);
}

/** A check in a line: the command, or the words to confirm. */
export function checkText(check: RunCheck): string {
  return check.type === "command" ? check.run : check.text;
}

/** A piece's checks from what Edit holds: commands and review points a line each, and the votes it had, untouched. */
export function checksFrom(commands: string, reviews: string, before: RunCheck[]): RunCheck[] {
  const lines = (text: string) => text.split("\n").map((line) => line.trim()).filter(Boolean);
  return [
    ...lines(commands).map((run): RunCheck => ({ type: "command", run })),
    ...lines(reviews).map((text): RunCheck => ({ type: "review", text })),
    ...before.filter((check) => check.type === "vote"),
  ];
}

/** `$0.05`, `$1.60–2.40`: one figure when the range is a point. */
export function estimateText(estimate: RunEstimate | null | undefined): string | null {
  if (!estimate) return null;
  const money = (value: number) => value.toFixed(2);
  return estimate.low === estimate.high ? `$${money(estimate.low)}` : `$${money(estimate.low)}–${money(estimate.high)}`;
}

/** The bound of a budget or the window level, or `null` for No limit (PRO-335). */
export function capAt(cap: Cap | null | undefined): number | null {
  return typeof cap === "number" ? cap : null;
}

/** `25 points`, `1 point`, or `No points limit`. */
export function pointsText(points: Cap): string {
  return points === "none" ? "No points limit" : `${points} ${points === 1 ? "point" : "points"}`;
}

/** `$15.00`, or `No dollar limit`. */
export function dollarsText(dollars: Cap): string {
  return dollars === "none" ? "No dollar limit" : `$${dollars.toFixed(2)}`;
}

/** `25 points`, `$15.00`, or both; `null` when the plan set none. */
export function budgetText(run: Pick<Run, "budget">): string | null {
  const parts = [
    run.budget.points != null ? pointsText(run.budget.points) : null,
    run.budget.dollars != null ? dollarsText(run.budget.dollars) : null,
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : null;
}

/** The kinds of piece, in the routing table's order, and what each is used for (`routing::KINDS`). */
export const PIECE_KINDS: { kind: PieceKind; usedFor: string }[] = [
  { kind: "search", usedFor: "Finding files, listing call sites" },
  { kind: "logs", usedFor: "Reading test output and logs" },
  { kind: "scoped-code", usedFor: "A bug fix or a change with a clear spec" },
  { kind: "review", usedFor: "Reviewing a diff" },
  { kind: "code", usedFor: "Everyday engineering" },
  { kind: "refactor", usedFor: "Architecture, large refactors" },
  { kind: "research", usedFor: "Deep research and analysis" },
  { kind: "verify", usedFor: "Checking an agent's result" },
];

export const ROUTED_AGENTS: { agent: RoutedAgent; name: string }[] = [
  { agent: "claude", name: "Claude Code" },
  { agent: "codex", name: "Codex" },
];

/** Tiers, smallest first, with the family each agent has there (`Tier::family`). */
export const TIERS: { tier: Tier; label: string; family: Record<RoutedAgent, string> }[] = [
  { tier: "small", label: "Small", family: { claude: "Haiku", codex: "Luna" } },
  { tier: "mid", label: "Mid", family: { claude: "Sonnet", codex: "Terra" } },
  { tier: "large", label: "Large", family: { claude: "Opus", codex: "Sol" } },
  { tier: "top", label: "Top", family: { claude: "Fable", codex: "Astra" } },
];

/** The efforts a row of the table may name, lowest first (`routing::EFFORTS`). */
export const ROUTE_EFFORTS = ["low", "medium", "high", "xhigh", "max"];

/** The built-in table (`routing::default_route`): what a row is when nobody changed it. */
export function defaultRoute(kind: PieceKind): Route {
  switch (kind) {
    case "search":
    case "logs":
      return { tier: "small" };
    case "code":
      return { tier: "large", effort: "medium" };
    case "refactor":
    case "research":
      return { tier: "top", effort: "medium" };
    default:
      return { tier: "mid", effort: "medium" };
  }
}

export function sameRoute(a: Route | undefined, b: Route | undefined): boolean {
  return a?.tier === b?.tier && (a?.effort ?? null) === (b?.effort ?? null);
}

/** The app's table: its changed rows over the built-in ones. */
export function appRouting(rows: RoutingRows | undefined): RoutingTable {
  return Object.fromEntries(
    PIECE_KINDS.map(({ kind }) => [kind, Object.fromEntries(ROUTED_AGENTS.map(({ agent }) => [agent, rows?.[kind]?.[agent] ?? defaultRoute(kind)]))]),
  ) as RoutingTable;
}

/** The colour a tier is marked with, wherever a model of it is named. */
export const TIER_DOT: Record<Tier, string> = { small: "text-info", mid: "text-add", large: "text-accent", top: "text-merged" };

/** What made a try differ from the one before it, as the tries of a piece say it. */
export const TRY_STEP_LABEL: Record<TryStep, string> = {
  first: "First try",
  retry: "Tried again, told what failed",
  effort: "Tried again with more effort, told what failed",
  tier: "Tried again on a stronger model",
  widened: "Tried again, allowed to change more files",
  lead: "Finished by the main agent",
};

/** How a try ended, in a word or two; a try with no outcome is under way or not yet started. */
export const TRY_OUTCOME_LABEL: Record<TryOutcome, string> = {
  done: "Done",
  failed: "Failed",
  partial: "Partly done",
  checkFailed: "Check failed",
  blocked: "Stuck",
  stopped: "Stopped",
};

/** Whether a try fell short in a way the next one may fix (`Outcome::fell_short`). */
export function fellShort(attempt: Pick<PieceTry, "outcome">): boolean {
  return attempt.outcome === "failed" || attempt.outcome === "partial" || attempt.outcome === "checkFailed";
}

/** `$0.61`; `$0.61+` when a model's tokens are not in it; `null` before any cost was read. */
export function costText(cost: number | null | undefined, unpriced?: string[]): string | null {
  if (cost == null) return null;
  return `$${cost.toFixed(2)}${unpriced?.length ? "+" : ""}`;
}

/** What a piece's tries cost so far: the run's own sum when it sent one, else the tries added up. */
export function pieceCost(piece: Pick<RunPiece, "tries" | "costUsd" | "costUnpricedModels">): { cost: number | null; unpriced: string[] } {
  const tries = piece.tries ?? [];
  const known = tries.filter((attempt) => attempt.costUsd != null);
  const cost = piece.costUsd !== undefined ? piece.costUsd : known.length ? known.reduce((sum, attempt) => sum + (attempt.costUsd ?? 0), 0) : null;
  const unpriced = piece.costUnpricedModels ?? [...new Set(tries.flatMap((attempt) => attempt.costUnpricedModels ?? []))];
  return { cost, unpriced };
}

/** Blocked, and the run hands it to the lead by itself (#1004): nothing waits on the person. */
export function goesToLead(piece: Pick<RunPiece, "state" | "toLead">): boolean {
  return piece.state === "blocked" && !!piece.toLead;
}

/** Paused on its own points of a window, and it goes on by itself at the reset (#1004): nothing waits on the person. */
export function waitsForReset(run: Pick<Run, "state" | "pause">): boolean {
  return run.state === "needsYou" && !!run.pause?.byItself && !!run.pause.resumeAt;
}

/** What each step a run took by itself is called in the Run view's list. */
export const AUTO_STEP_LABEL: Record<AutoStep, string> = {
  askedVerifierAgain: "Asked the reviewer again",
  handedToLead: "Given to the main agent",
  acceptedBaseFailure: "Failed before this change too",
  waitsForReset: "Waits for the usage reset",
  wentOnAfterReset: "Went on after the reset",
  ignoredStaleReport: "Ignored a late report",
  stoppedOldWorker: "Stopped an earlier agent",
};

/** The ladder ran out: the piece is blocked and its last try fell short (`Piece::gave_up`). */
export function gaveUp(piece: Pick<RunPiece, "state" | "tries">): boolean {
  const last = piece.tries?.[piece.tries.length - 1];
  return piece.state === "blocked" && !!last && fellShort(last);
}

export const RUN_STATE_LABEL: Record<RunState, string> = {
  planned: "Ready to start",
  awaitingApproval: "Waiting for your approval",
  running: "Working",
  needsYou: "Paused, needs you",
  verifying: "Checking results",
  merging: "Merging",
  done: "Done",
  stopped: "Stopped",
  failed: "Failed",
};

export const PIECE_STATE_LABEL: Record<ShownPieceState, string> = {
  queued: "Queued",
  waiting: "Waiting",
  running: "Working",
  stalled: "Stalled",
  verifying: "Checking",
  done: "Done",
  blocked: "Stuck",
  failed: "Failed",
  stopped: "Stopped",
  skipped: "Skipped",
  lead: "With the main agent",
};

/** What each check looks at, as a piece's panel names it (`verify::Gate`), in the order they run. */
export const GATE_LABEL: Record<RunGate, string> = {
  report: "Reported its result",
  scope: "Changed only its own files",
  branch: "Everything is committed",
  commands: "Its commands pass",
  review: "Read by a reviewer",
};
/** The same check when it did not pass, as what went wrong. */
export const GATE_FAILED_LABEL: Record<RunGate, string> = {
  report: "It gave no usable report",
  scope: "It changed files that are not its own",
  branch: "Not everything is committed",
  commands: "A command failed",
  review: "A reviewer did not pass it",
};
export const GATE_ORDER: RunGate[] = ["report", "scope", "branch", "commands", "review"];

/** The check of a piece's current try, when it has one. */
export function pieceCheck(piece: Pick<RunPiece, "tries">): RunVerification | undefined {
  return piece.tries?.[piece.tries.length - 1]?.verification;
}

/** What a piece being checked waits on: the gates TerminalX runs itself, or a verifier's answer. */
export function verifyingText(piece: Pick<RunPiece, "tries">): string {
  const review = pieceCheck(piece)?.review;
  if (!review) return "Running its checks";
  if (review.verifiers.some((verifier) => verifier.waiting && !verifier.verdict && !verifier.problem)) return "The reviewer asks you something";
  if (review.voters === 1) return "A reviewer is reading it";
  const answered = review.verifiers.filter((verifier) => verifier.verdict || verifier.problem).length;
  return `Reviewers are reading it, ${answered} of ${review.voters} answered`;
}

/** `38s`, `2m 05s`: how long a command ran. */
export function durationText(millis: number): string {
  const seconds = Math.max(1, Math.round(millis / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}

/** `5.2k tokens`, `870 tokens`; `null` before any was read. */
export function tokensText(tokens: number | null | undefined): string | null {
  if (tokens == null) return null;
  return `${tokens >= 1000 ? `${(tokens / 1000).toFixed(tokens >= 100_000 ? 0 : 1).replace(/\.0$/, "")}k` : tokens} tokens`;
}

/** What a review's verifiers used together; `null` before any was read. */
export function reviewTokens(review: RunReview | undefined): number | null {
  const read = (review?.verifiers ?? []).filter((verifier) => verifier.tokens);
  return read.length ? read.reduce((sum, verifier) => sum + verifier.tokens!.input + verifier.tokens!.output + verifier.tokens!.cacheRead + verifier.tokens!.cacheWrite, 0) : null;
}

/** The 1-based place of each piece in the plan: what "After" names, as the plan's rows are numbered. */
export function pieceNumbers(run: Pick<Run, "pieces">): Record<string, number> {
  return Object.fromEntries(run.pieces.map((piece, index) => [piece.id, index + 1]));
}

/** The pieces a piece still waits for, by id: those it depends on that are not done. A Done piece is never named (PRO-383). */
export function openDependencies(run: Pick<Run, "pieces">, piece: Pick<RunPiece, "dependsOn">): RunPiece[] {
  return piece.dependsOn.flatMap((id) => run.pieces.find((other) => other.id === id && other.state !== "done") ?? []);
}

/** A queued piece held up by a dependency that cannot go on by itself (18.03): blocked, failed or stopped, or held up in turn. */
export function heldUp(run: Pick<Run, "pieces">, piece: Pick<RunPiece, "state" | "dependsOn">, seen = new Set<string>()): boolean {
  if (piece.state !== "queued") return false;
  return openDependencies(run, piece).some((dep) => {
    if (seen.has(dep.id)) return false;
    seen.add(dep.id);
    return ["blocked", "failed", "stopped"].includes(dep.state) || heldUp(run, dep, seen);
  });
}

/** A piece's state as the Run view shows it: a queued piece held up by a blocked one is Waiting (18.03). */
export type ShownPieceState = PieceState | "waiting";
export function shownPieceState(run: Pick<Run, "pieces">, piece: Pick<RunPiece, "state" | "dependsOn">): ShownPieceState {
  return heldUp(run, piece) ? "waiting" : piece.state;
}

const settingsRequests = new Set<() => void>();
/** Open Settings → Runs, from wherever a run's limits are shown. */
export function requestOrchestratorSettings() {
  settingsRequests.forEach((listener) => listener());
}
export function onOrchestratorSettingsRequest(listener: () => void): () => void {
  settingsRequests.add(listener);
  return () => {
    settingsRequests.delete(listener);
  };
}

/** Which sessions show their Run view in place of the chat. Kept while the window lives: a session comes back as it was left. */
let runViews: Record<string, boolean> = {};
const runViewListeners = new Set<() => void>();
const __subscribe_runViewListeners = (listener: () => void) => { runViewListeners.add(listener); return () => { runViewListeners.delete(listener); }; };
export function showRunView(sessionId: string, shown: boolean) {
  if (!!runViews[sessionId] === shown) return;
  runViews = { ...runViews, [sessionId]: shown };
  runViewListeners.forEach((listener) => listener());
}
export function useRunViewShown(sessionId: string): boolean {
  const all = useSyncExternalStore(
    __subscribe_runViewListeners,
    () => runViews,
    () => runViews,
  );
  return !!all[sessionId];
}

/** Where one piece stands in the merge: what its row of the merge table shows. */
export type MergeRowState = MergeState | "merging" | "waiting" | "notAccepted";

export const MERGE_STATE_LABEL: Record<MergeRowState, string> = {
  merged: "Merged",
  nothingToMerge: "Nothing to merge",
  conflict: "Conflict",
  integrationFailed: "Check failed",
  skipped: "Left out",
  failed: "Not merged",
  merging: "Merging",
  waiting: "Waiting",
  notAccepted: "Not accepted",
};

/** A commit as a row names it. */
export function shortCommit(commit: string | undefined): string {
  return commit ? commit.slice(0, 7) : "";
}

/** The merge record of a piece that is about the result it is accepted with now. A piece sent back to
 * work, or accepted again at another commit, has none: what was merged before says nothing of it. */
export function currentMerge(piece: RunPiece) {
  if (piece.state !== "done" || !piece.merge) return undefined;
  const accepted = pieceCheck(piece)?.facts?.commit;
  return !accepted || accepted === piece.merge.commit ? piece.merge : undefined;
}

/** Its accepted result is in the lead's branch, or it has nothing to bring (`Piece::merged` in the engine). */
export function pieceMerged(piece: RunPiece): boolean {
  const merge = currentMerge(piece);
  return merge?.state === "merged" || merge?.state === "nothingToMerge";
}

export interface MergeRow {
  piece: RunPiece;
  number: number;
  state: MergeRowState;
  /** The pieces it depends on that are not merged, by their number. */
  waitsFor: number[];
}

/** The merge table: every piece with something to merge, in the order they are merged. */
export function mergeRows(run: Run): MergeRow[] {
  const numbers = pieceNumbers(run);
  const order = run.mergeOrder ?? run.pieces.map((piece) => piece.id);
  return order.flatMap((id) => {
    const piece = run.pieces.find((candidate) => candidate.id === id);
    if (!piece) return [];
    const merge = currentMerge(piece);
    if (merge?.state === "nothingToMerge") return [];
    const waitsFor = piece.dependsOn.filter((on) => !run.pieces.some((other) => other.id === on && pieceMerged(other))).map((on) => numbers[on]).filter(Boolean);
    const merging = !!run.mergeUnderWay && run.merge?.pending?.piece === piece.id;
    // A piece a person skipped (PRO-361) is left out as one skipped from a merge is: shown, never merged.
    const state: MergeRowState = merging ? "merging" : merge ? merge.state : piece.state === "skipped" ? "skipped" : piece.state === "done" ? "waiting" : "notAccepted";
    return [{ piece, number: numbers[piece.id], state, waitsFor }];
  });
}

/** The pieces that only read: each is accepted and has nothing to merge. */
export function readOnlyPieces(run: Run): number[] {
  const numbers = pieceNumbers(run);
  return run.pieces.filter((piece) => currentMerge(piece)?.state === "nothingToMerge").map((piece) => numbers[piece.id]);
}

/** The pieces a conflict is with: the ones already merged that changed the same files, by number. */
export function conflictsWith(run: Run, piece: RunPiece): number[] {
  const numbers = pieceNumbers(run);
  const ids = new Set((piece.merge?.files ?? []).flatMap((file) => file.with ?? []));
  return [...ids].map((id) => numbers[id]).filter(Boolean).sort((a, b) => a - b);
}

/** `3`, `3 and 5`, `2, 3 and 5`. */
export function numberList(numbers: number[]): string {
  return numbers.length <= 1 ? numbers.join("") : `${numbers.slice(0, -1).join(", ")} and ${numbers[numbers.length - 1]}`;
}

/** What a row's last column says of its piece. */
export function mergeNote(run: Run, row: MergeRow): string {
  const merge = row.piece.merge;
  switch (row.state) {
    case "conflict": {
      const files = merge?.files?.length ?? 0;
      const others = conflictsWith(run, row.piece);
      return `${files} ${files === 1 ? "file conflicts" : "files conflict"}${others.length ? ` with piece ${numberList(others)}` : ""}`;
    }
    case "integrationFailed":
      return merge?.byHand ? "Merged by the main agent, not undone" : "The merge was undone";
    case "merged":
      return merge?.byHand ? "Merged by the main agent" : "";
    case "skipped":
      return row.piece.state === "skipped" ? "Skipped, the run goes on without it" : "Left out of the last merge";
    case "failed":
      return merge?.note ?? "Git could not merge it";
    case "merging":
      return run.merge?.pending?.after ? "Running the check" : "";
    case "notAccepted":
      return `Its result is not accepted yet (${PIECE_STATE_LABEL[row.piece.state].toLowerCase()})`;
    case "waiting":
      return row.waitsFor.length ? `After ${numberList(row.waitsFor)}` : run.merge?.stoppedAt ? `The merge stopped at ${pieceNumbers(run)[run.merge.stoppedAt] ?? run.merge.stoppedAt}` : "";
    default:
      return "";
  }
}

/** The line under a run's goal while its pieces are merged: how far, and what holds it up. */
export function mergeSubtitle(run: Run): string {
  // What a person skipped is not a branch to bring in.
  const rows = mergeRows(run).filter((row) => row.piece.state !== "skipped");
  const numbers = pieceNumbers(run);
  const merged = rows.filter((row) => row.state === "merged").length;
  const count = `${merged} of ${rows.length} ${rows.length === 1 ? "piece is" : "pieces are"} merged`;
  if (run.state === "done") return `Every piece is merged into ${run.merge?.into || "this session's branch"} and the checks passed on the result. Nothing was pushed.`;
  if (run.mergeUnderWay) return `${count}.`;
  const stopped = run.merge?.stoppedAt ? rows.find((row) => row.piece.id === run.merge?.stoppedAt) : undefined;
  if (stopped?.state === "conflict") return `${count}, piece ${numbers[stopped.piece.id]} conflicts.`;
  if (stopped) return `${count}, piece ${numbers[stopped.piece.id]} could not be merged.`;
  const failed = rows.filter((row) => row.state === "integrationFailed").map((row) => row.number);
  if (failed.length) return `${count}, the check failed after piece ${numberList(failed)}.`;
  // A lead's take-over records its cost under `merge` before any merge began: `into` says one did.
  if (!run.merge?.into) return `Every piece passed its checks. ${rows.length} ${rows.length === 1 ? "piece is" : "pieces are"} ready to merge into this session's branch.`;
  if (rows.length > 0 && merged === rows.length) return run.reason ? "Every piece is merged, but a check failed on the result." : "Every piece is merged.";
  return `${count}.`;
}

/** Why a file conflicts, from the plan and the merges alone: who was given it, and who else changed it. */
export function conflictReasons(run: Run, piece: RunPiece): string[] {
  const numbers = pieceNumbers(run);
  const self = numbers[piece.id];
  return (piece.merge?.files ?? []).map((file) => {
    const name = file.path.split("/").pop() ?? file.path;
    const others = (file.with ?? []).map((id) => numbers[id]).filter(Boolean);
    if (file.owner && file.owner !== piece.id) return `${name} is listed under piece ${numbers[file.owner] ?? file.owner} only, but piece ${self} changed it too.`;
    if (others.length) return `${name} was changed by piece ${numberList(others)}, already merged, and by piece ${self}, each from the same starting point.`;
    return `${name} changed on this session's branch after piece ${self} was started.`;
  });
}
/** `16:10`, or `Tue 16:10` when not today: when a usage window resets. */
export function resetClock(at: number, now = Date.now()): string {
  const date = new Date(at);
  const time = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
  return new Date(now).toDateString() === date.toDateString() ? time : `${date.toLocaleDateString([], { weekday: "short" })} ${time}`;
}

/** `Claude 5h`: a window by its agent, as the status bar labels it. */
export function windowName(window: Pick<RunWindowUse, "agent" | "label">): string {
  const agent = window.agent === "claude" ? "Claude" : window.agent === "codex" ? "Codex" : window.agent;
  return `${agent} ${window.label}`;
}

/** `5h window at 41% · resets 16:10`. */
export function windowLine(window: RunWindowUse, now = Date.now()): string {
  const reset = window.resetsAt ? ` · resets ${resetClock(window.resetsAt, now)}` : "";
  return `${window.label} window at ${Math.round(window.percent)}%${reset}`;
}

/** The window the run has used most of: what its points budget is read against. */
export function mainWindow(run: Pick<Run, "usage">): RunWindowUse | null {
  const windows = run.usage?.windows ?? [];
  if (!windows.length) return null;
  return [...windows].sort((a, b) => b.points - a.points || b.percent - a.percent)[0];
}

/** Why a queued piece the lead asked for has not started. */
export function holdText(run: { limits: RunLimits }, hold: RunHold): string {
  switch (hold) {
    case "runLimit":
      return `Waits for a free place: ${run.limits.workers} ${run.limits.workers === 1 ? "agent works" : "agents work"} at once in this run`;
    case "appLimit":
      return "Waits for a free place: the app runs as many agents as it allows";
    case "budget":
      return "Waits for you: the run reached its limit";
  }
}

/** A piece whose accepted result did not get into the lead's branch: it conflicts, failed the integration check, or git could not merge it. */
export function unresolvedMerge(piece: RunPiece): boolean {
  const state = currentMerge(piece)?.state;
  return state === "conflict" || state === "integrationFailed" || state === "failed";
}

/** Pieces counted as done: accepted, and not stopped at the merge (18.04 counts a conflicted piece as not done). */
export function donePieces(run: Pick<Run, "pieces">): RunPiece[] {
  return run.pieces.filter((piece) => piece.state === "done" && !unresolvedMerge(piece));
}

/** Nothing more comes of it in this run: done, or left out by a person. */
export function pieceSettled(piece: RunPiece): boolean {
  return piece.state === "done" || piece.state === "skipped";
}

/**
 * The header's Merge button (18.01, 18.04): shown while the run is live, enabled only once every
 * piece is done (or skipped) and no merge stopped on an unresolved conflict. `null` for a run that
 * shows none: one not started, and one that failed, was stopped or is done.
 */
export function mergeButton(run: Run): { label: string; disabled: boolean; why?: string } | null {
  if (!["running", "needsYou", "verifying", "merging"].includes(run.state)) return null;
  const label = run.mergeUnderWay ? "Merging" : run.merge?.into ? "Continue merge" : "Merge";
  if (!run.pieces.every(pieceSettled)) return { label, disabled: true, why: "Merge unlocks when every piece is done." };
  const stopped = run.merge?.stoppedAt ? run.pieces.find((piece) => piece.id === run.merge?.stoppedAt) : undefined;
  if (stopped && currentMerge(stopped)?.state === "conflict") {
    return { label, disabled: true, why: `Piece ${pieceNumbers(run)[stopped.id] ?? stopped.id} conflicts. Send it back, give it to the main agent, or skip it, then continue.` };
  }
  return { label, disabled: !!run.mergeUnderWay };
}

/** The pieces that depend on `id` and have not started, directly or through one another: what skipping it leaves out with it. */
export function skippedWith(run: Pick<Run, "pieces">, id: string): RunPiece[] {
  const out = new Set([id]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const piece of run.pieces) {
      if (!out.has(piece.id) && piece.state === "queued" && !piece.worker && piece.dependsOn.some((on) => out.has(on))) {
        out.add(piece.id);
        grew = true;
      }
    }
  }
  return run.pieces.filter((piece) => piece.id !== id && out.has(piece.id));
}

/** `After 3, 4 and 5`: what a piece waits for, by number. With `open`, only the pieces that are not done yet. */
export function afterText(run: Pick<Run, "pieces">, piece: Pick<RunPiece, "dependsOn">, open = false): string | null {
  const numbers = pieceNumbers(run);
  const on = (open ? openDependencies(run, piece).map((dep) => dep.id) : piece.dependsOn).map((id) => numbers[id]).filter(Boolean).sort((a, b) => a - b);
  return on.length ? `After ${numberList(on)}` : null;
}

/** The four groups a person thinks of a run's pieces in; the Board's columns and the progress line follow them. */
export type PieceGroup = "needsYou" | "working" | "waiting" | "settled";
export function pieceGroup(piece: RunPiece): PieceGroup {
  if (unresolvedMerge(piece)) return "needsYou";
  switch (piece.state) {
    case "blocked":
      return goesToLead(piece) ? "working" : "needsYou";
    case "failed":
      return "needsYou";
    case "verifying":
      return pieceCheck(piece)?.review?.verifiers.some((verifier) => verifier.waiting && !verifier.verdict && !verifier.problem) ? "needsYou" : "working";
    case "running":
    case "stalled":
    case "lead":
      return "working";
    case "queued":
      return "waiting";
    case "done":
    case "skipped":
    case "stopped":
      return "settled";
  }
}

/** How far a started run is, in a sentence: `2 of 6 done, 3 under way, 1 waiting`. */
export function progressText(run: Pick<Run, "pieces">): string {
  const count = (group: PieceGroup) => run.pieces.filter((piece) => pieceGroup(piece) === group).length;
  const skipped = run.pieces.filter((piece) => piece.state === "skipped").length;
  return [
    `${donePieces(run).length} of ${run.pieces.length} done`,
    count("needsYou") ? `${count("needsYou")} stuck` : null,
    count("working") ? `${count("working")} under way` : null,
    count("waiting") ? `${count("waiting")} waiting` : null,
    skipped ? `${skipped} skipped` : null,
  ].filter(Boolean).join(", ");
}

/** A failed check in a line: the command and how it ended, the files it may not change, or the first thing a reviewer said. */
export function gateFailureLine(gate: GateResult): string {
  const command = gate.commands?.find((ran) => !ran.passed);
  if (command) return `\`${command.run}\` ${command.exitCode != null ? `failed with exit code ${command.exitCode}` : "did not finish"}`;
  const lines = (gate.detail ?? "").split("\n").map((line) => line.trim()).filter(Boolean);
  const named = lines.filter((line) => line.startsWith("- ")).map((line) => line.slice(2));
  if (gate.gate === "scope" && named.length) return `it changed ${named.join(", ")}, which is not among its files`;
  if (gate.gate === "review" && named.length) return named[0];
  return lines[0] ?? "a check failed";
}

/**
 * Why a piece is stuck, in a line, for whoever has to decide: what failed in its last try and after how many, and
 * the file the fix is in when that is another piece's. The runtime's own note only where there is nothing better.
 */
export function stuckText(run: Pick<Run, "pieces">, piece: RunPiece): string {
  const tries = (piece.tries ?? []).filter((attempt) => attempt.step !== "lead");
  const last = tries[tries.length - 1];
  const gate = last?.verification?.gates.find((ran) => !ran.passed);
  const after = tries.length > 1 ? ` after ${tries.length} tries` : "";
  const cause = gate ? `${gateFailureLine(gate)}${after}` : piece.note ?? "It ended without a report";
  const outside = piece.outside?.length === 1 ? piece.outside[0] : undefined;
  if ((piece.outside?.length ?? 0) > 1) return `${sentence(cause)} The fix is in files outside its own.`;
  if (!outside) return sentence(cause);
  const owner = outside.owner ? pieceNumbers(run)[outside.owner] : undefined;
  return `${sentence(cause)} The fix is in \`${outside.path.split("/").pop()}\`${owner ? `, which belongs to piece ${owner}` : ", outside its files"}.`;
}
const sentence = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1).trimEnd().replace(/[.:;]+$/, "")}.`;

/** Every file the accepted results changed, with its lines summed over the pieces: what the person is about to merge. */
export function changedFiles(run: Pick<Run, "pieces">): { path: string; added?: number; removed?: number }[] {
  const files = new Map<string, { path: string; added?: number; removed?: number }>();
  for (const piece of run.pieces) {
    if (piece.state !== "done") continue;
    const facts = pieceCheck(piece)?.facts;
    for (const change of facts?.changes?.length ? facts.changes : (facts?.files ?? []).map((path): { path: string; added?: number; removed?: number } => ({ path }))) {
      const before = files.get(change.path);
      const sum = (a?: number, b?: number) => (a == null && b == null ? undefined : (a ?? 0) + (b ?? 0));
      files.set(change.path, { path: change.path, added: sum(before?.added, change.added), removed: sum(before?.removed, change.removed) });
    }
  }
  return [...files.values()].sort((a, b) => a.path.localeCompare(b.path));
}

/** What a run may use, in one sentence: its budget in the form its agents' logins draw on, where it pauses, and how many work at once. */
export function limitsText(run: Pick<Run, "limits" | "usage" | "budget">): string | null {
  const limits = run.limits;
  if (!limits) {
    const budget = budgetText(run);
    return budget ? `Uses at most ${budget}.` : null;
  }
  const subscription = run.usage ? !!run.usage.subscription || !run.usage.apiKey : true;
  const apiKey = run.usage ? !!run.usage.apiKey || !run.usage.subscription : true;
  const points = capAt(limits.points);
  const dollars = capAt(limits.dollars);
  const ceiling = capAt(limits.ceiling);
  const uses = [
    subscription ? (points === null ? "no limit on your subscription" : `at most ${points}% of a subscription window`) : null,
    apiKey ? (dollars === null ? "no limit on API spend" : `at most $${dollars.toFixed(2)} on the API`) : null,
  ].filter(Boolean).join(" and ");
  const pause = subscription ? (ceiling === null ? ", and may fill the whole window" : `, and pauses when a window is ${ceiling}% full`) : "";
  return `Uses ${uses}${pause}. Up to ${limits.workers} ${limits.workers === 1 ? "agent" : "agents"} at once.`;
}
