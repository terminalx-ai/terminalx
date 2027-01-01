import type { SessionStatusInput } from "./sessionStatus";
import { conversationSteps, extractTurnFocus, toolWork } from "./steps";
import { messageTime, type ToolCall, type Transcript, type Turn } from "./transcript";

/**
 * The standing line over the message box: what is done, what is open, what
 * comes next. It says only what is on record: the agent's own steps, a team's
 * tasks, a run's pieces, and facts the app knows by itself. Nothing is read
 * out of the agent's prose, and where nothing is known there is no line.
 */
export type ProgressPhase = "working" | "waiting" | "paused" | "ended" | "stopped" | "failed";

export interface ProgressStep {
  title: string;
  activeTitle?: string;
  status: "done" | "in_progress" | "pending" | "skipped" | "failed" | "blocked" | "needs_you" | "stopped";
  /** Whose it is, in a team. */
  by?: string;
}

export interface TestRun {
  /** `ran`: how it ended is not on record as its own result, for example behind a pipe. */
  outcome: "passed" | "failed" | "ran";
  at?: string;
  /** Files were edited after it. */
  edited?: boolean;
}

export interface ProgressInput {
  phase: ProgressPhase;
  /** Now, in ms: what an unchanged list is measured against while the agent works. */
  now: number;
  /** When the last turn ended: what it is measured against afterwards. */
  endedAt?: string;
  /** Whose steps these are, when not this chat's own agent's. */
  scope?: "Team" | "Run";
  steps?: { items: readonly ProgressStep[]; changedAt?: string; earlier?: boolean } | null;
  /** The agent's own "step 3 of 5", when it gave no list. */
  report?: { step: string; index: number; total: number } | null;
  /** What it says it is on, when it gave neither. */
  focus?: string;
  /** Other agents of the team at work now. */
  agents?: number;
  /** Files the running turn edited. */
  files?: number;
  tests?: TestRun | null;
  /** The session's row facts: its pull request and what its workspace holds. */
  branch?: Pick<SessionStatusInput, "branch" | "branchStatus" | "work" | "sharedBranch"> | null;
}

export interface Progress {
  phase: ProgressPhase;
  /** The state in a word, for a dot and its colour. */
  word: string;
  tone: "working" | "attention" | "done" | "failed" | "quiet";
  scope?: "Team" | "Run";
  /** "3 of 7 done, 4 open". */
  count?: string;
  next?: { label: "Now" | "Next" | "Needs you"; title: string };
  facts: string[];
  /** Since when the steps have not changed, when that is long. */
  unchangedSince?: string;
  steps: readonly ProgressStep[];
  /** The steps are from a turn before the last one. */
  earlier?: boolean;
}

/** An agent at work touches its list more often than this. */
export const STEPS_OLD_MS = 10 * 60_000;

const WORDS: Record<ProgressPhase, { word: string; tone: Progress["tone"] }> = {
  working: { word: "Working", tone: "working" },
  waiting: { word: "Needs you", tone: "attention" },
  paused: { word: "Paused", tone: "quiet" },
  ended: { word: "Ended", tone: "quiet" },
  stopped: { word: "Stopped", tone: "quiet" },
  failed: { word: "Failed", tone: "failed" },
};

const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const isOpen = (step: ProgressStep) => step.status !== "done" && step.status !== "skipped" && step.status !== "stopped";

/** The steps that are not done, in order: what a "Continue" would go on with. */
export function openSteps(progress: Pick<Progress, "steps"> | null | undefined): ProgressStep[] {
  return progress?.steps.filter(isOpen) ?? [];
}

/**
 * Whether a chat offers "Continue": its agent ended its turn by itself while
 * its own steps from that turn are still open. Never for a team or a run,
 * which go on without the chat, nor for steps from an earlier turn, which the
 * person may have dropped. Where a question is open the answer goes on with
 * the work, and a task still running wakes the agent itself. Whoever shows
 * the offer adds what only it knows: that this person may write here, and
 * that no message waits.
 */
export function offersContinue(progress: Progress | null | undefined, transcript: Pick<Transcript, "pendingAsks" | "terminalPrompt" | "lateQuestion" | "tasks">): boolean {
  return progress?.phase === "ended" && !progress.scope && !progress.earlier && openSteps(progress).length > 0
    && !transcript.pendingAsks.length && !transcript.terminalPrompt && !transcript.lateQuestion && !transcript.tasks.length;
}

function countOf(steps: readonly ProgressStep[], phase: ProgressPhase, group: boolean): string {
  const count = (status: ProgressStep["status"]) => steps.filter((step) => step.status === status).length;
  const done = count("done");
  const noun = group ? "task" : "step";
  if (done === steps.length) return done === 1 ? `The one ${noun} is done` : done === 2 ? `Both ${noun}s done` : `All ${done} ${noun}s done`;
  const parts = [`${done} of ${steps.length} done`];
  const add = (number: number, words: string) => { if (number) parts.push(`${number} ${words}`); };
  if (group) {
    add(count("needs_you"), "needs you");
    add(count("in_progress"), "under way");
    add(count("blocked"), "blocked");
  } else if (phase !== "working" && phase !== "waiting") {
    add(count("pending") + count("in_progress"), "open");
  }
  add(count("failed"), "failed");
  add(count("stopped"), "stopped");
  add(count("skipped"), "skipped");
  return parts.join(", ");
}

function nextOf(steps: readonly ProgressStep[], phase: ProgressPhase): Progress["next"] {
  const title = (step: ProgressStep) => step.status === "in_progress" && phase === "working" ? step.activeTitle ?? step.title : step.title;
  const asks = steps.find((step) => step.status === "needs_you");
  if (asks) return { label: "Needs you", title: asks.title };
  const active = steps.filter((step) => step.status === "in_progress");
  if (active.length) {
    // A turn that is over works on nothing: what it was on is what comes next.
    const label = phase === "working" || phase === "waiting" ? "Now" : "Next";
    return { label, title: active.length > 1 && label === "Now" ? `${title(active[0])} and ${active.length - 1} more` : title(active[0]) };
  }
  const pending = steps.find((step) => step.status === "pending");
  return pending && { label: "Next", title: pending.title };
}

function branchFacts(branch: ProgressInput["branch"]): string[] {
  // Another session on the branch carries its pull request.
  if (!branch || branch.sharedBranch) return [];
  const known = branch.branchStatus?.checked && branch.branchStatus.branch === branch.branch ? branch.branchStatus : null;
  const pr = known?.pr;
  const work = branch.work === "uncommitted" ? "Changes not committed" : null;
  if (!pr) return work ? [work] : branch.work === "committed" ? [known ? "Committed, no pull request" : "Changes committed"] : [];
  const name = `PR #${pr.number}`;
  const state = pr.state === "MERGED" ? "merged" : pr.state === "CLOSED" ? "closed"
    : pr.mergeable === "CONFLICTING" ? "has conflicts"
      : pr.checks === "FAILURE" || pr.checks === "ERROR" ? "checks failing"
        : pr.inMergeQueue ? "in the merge queue"
          : pr.checks === "PENDING" || pr.checks === "EXPECTED" ? "checks running"
            : `${pr.draft ? "draft" : "open"}${pr.checks === "SUCCESS" ? ", checks passed" : ""}`;
  return [`${name} ${state}`, ...(work ? [work] : [])];
}

const dayFormatters = new Map<string, Intl.DateTimeFormat>();

/** The calendar day of a moment in the reader's zone, and its number, counted without one: a day with a change of the clock is a day too. */
function dayOf(ms: number, timeZone?: string): { year: number; number: number } {
  let formatter = dayFormatters.get(timeZone ?? "");
  if (!formatter) dayFormatters.set(timeZone ?? "", formatter = new Intl.DateTimeFormat("en-US", { year: "numeric", month: "numeric", day: "numeric", timeZone }));
  const [month, day, year] = formatter.format(ms).split("/").map(Number);
  return { year, number: Date.UTC(year, month - 1, day) / (24 * 60 * 60_000) };
}

/**
 * The time a line that is drawn again each minute goes by. One whose work is over says only on which day something
 * was, so it keeps the time it has until the day is over.
 */
export const lineTime = (before: number, ticking: boolean, now = Date.now()): number => (ticking || dayOf(before).number !== dayOf(now).number ? now : before);

/** When something was, in the middle of a sentence: "14:05" on the day itself, then "yesterday at 14:05", then "2 Jan at 14:05". */
function whenOf(iso: string | undefined, now: number, locales?: string, timeZone?: string): { time: string; day?: string; dated?: boolean } | undefined {
  const time = messageTime(iso, locales, timeZone)?.short;
  if (!iso || !time) return undefined;
  const then = dayOf(Date.parse(iso), timeZone);
  const today = dayOf(now, timeZone);
  if (then.number >= today.number) return { time };
  if (then.number === today.number - 1) return { time, day: "yesterday" };
  const date = new Intl.DateTimeFormat(locales, { month: "short", day: "numeric", ...(then.year === today.year ? {} : { year: "numeric" }), timeZone });
  return { time, day: date.format(Date.parse(iso)), dated: true };
}

/** The line, or `null` when nothing is known that the chat does not already show. */
export function progressOf(input: ProgressInput, locales?: string, timeZone?: string): Progress | null {
  const { scope } = input;
  // The main agent's turn is over while its agents go on: the work is not.
  const phase = scope && input.agents && input.phase === "ended" ? "working" : input.phase;
  const when = (iso?: string) => whenOf(iso, input.now, locales, timeZone);
  const steps = input.steps?.items ?? [];
  const facts: string[] = [];
  let count: string | undefined;
  let next: Progress["next"];
  let unchangedSince: string | undefined;

  if (steps.length) {
    count = countOf(steps, phase, !!scope);
    next = nextOf(steps, phase);
    const changed = Date.parse(input.steps?.changedAt ?? "");
    const until = phase === "working" || phase === "waiting" ? input.now : Date.parse(input.endedAt ?? "");
    if (steps.some(isOpen) && Number.isFinite(changed) && (input.steps?.earlier || until - changed > STEPS_OLD_MS)) {
      const since = when(input.steps?.changedAt);
      unchangedSince = since && (since.day ? `${since.day} at ${since.time}` : since.time);
    }
  } else if (input.report) {
    count = `Step ${input.report.index} of ${input.report.total}`;
    next = { label: phase === "working" || phase === "waiting" ? "Now" : "Next", title: input.report.step };
  } else if (input.focus && phase === "working") {
    next = { label: "Now", title: input.focus };
  }

  if (input.agents) facts.push(`${plural(input.agents, "agent")} working`);
  if (phase === "working" && input.files) facts.push(`${plural(input.files, "file")} edited`);
  facts.push(...branchFacts(input.branch));
  if (input.tests) {
    const at = when(input.tests.at);
    const said = { passed: "Tests passed", failed: "Tests failed", ran: "Tests ran" }[input.tests.outcome];
    facts.push(`${said}${at ? `${at.dated ? " on" : ""}${at.day ? ` ${at.day}` : ""} at ${at.time}` : ""}${input.tests.edited ? ", before the last edit" : ""}`);
  }
  if (!count && !next && !facts.length) return null;

  const allDone = steps.length > 0 && !steps.some(isOpen);
  const state = phase === "ended" && allDone ? { word: "Done", tone: "done" as const }
    // A piece or task that asks for the person is what matters, whoever else still works.
    : next?.label === "Needs you" ? WORDS.waiting : WORDS[phase];
  return { phase, ...state, ...(scope ? { scope } : {}), count, next, facts, unchangedSince, steps, ...(input.steps?.earlier ? { earlier: true } : {}) };
}

/** The parts after the state word, in the order the line shows them. */
export function progressParts(progress: Progress): string[] {
  return [
    progress.count && (progress.scope ? `${progress.scope}: ${progress.count}` : progress.count),
    progress.next && `${progress.next.label}: ${progress.next.title}`,
    ...progress.facts,
    progress.unchangedSince && `Steps unchanged since ${progress.unchangedSince}`,
  ].filter((part): part is string => !!part);
}

/** The parts for a line that is cut off at its end: how old the steps are comes before what they say is next. */
export function compactParts(progress: Progress): string[] {
  const { count, unchangedSince, ...rest } = progress;
  if (!count || !unchangedSince) return progressParts(progress);
  return [...progressParts({ ...rest, count, next: undefined, facts: [] }), `unchanged since ${unchangedSince}`, ...progressParts({ ...rest, count: undefined })];
}

/** The whole line in words, for a screen reader and a tooltip. */
export function progressText(progress: Progress): string {
  return [progress.word, ...progressParts(progress)].join(" · ");
}

// Test runs.

const RUNNERS = [
  /^(?:vitest|jest|mocha|ava|pytest|py\.test|rspec|phpunit|ctest|tox|nox)(?:\s|$)/,
  /^(?:playwright|cypress)\s+(?:test|run)(?:\s|$)/,
  /^python[\d.]*\s+(?:-\w\s+)*-m\s+(?:pytest|unittest)(?:\s|$)/,
  /^cargo\s+(?:\+\S+\s+)?(?:test|nextest\s+run)(?:\s|$)/,
  /^(?:go|swift|dotnet|deno|mix|bun|flutter|dart|zig\s+build)\s+test(?:\s|$)/,
  /^(?:npm|pnpm|yarn)\s+(?:(?:--dir|-C|--filter|-F|--prefix)\s+\S+\s+)*(?:run\s+)?test(?::\S+)?(?:\s|$)/,
  /^bun\s+run\s+test(?::\S+)?(?:\s|$)/,
  /^(?:\S*\/)?(?:gradlew?|mvnw?)\s+(?:.*\s)?(?:test|check|verify)(?:\s|$)/,
  /^xcodebuild\s+(?:.*\s)?test(?:\s|$)/,
  /^node\s+(?:.*\s)?--test(?:\s|$)/,
  /^make\s+(?:.*\s)?(?:test|check)(?:\s|$)/,
];
const NOT_A_RUN = /\s(?:--help|-h|--version|--list|--no-run|--collect-only|--listTests)(?:\s|$)/;

/** A shell line's commands and what joins each to the next, quotes respected. */
function shellParts(line: string): { command: string; then: string }[] {
  const out: { command: string; then: string }[] = [];
  let command = "";
  let quote = "";
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (char === "\\" && quote !== "'") { command += char + (line[++i] ?? ""); continue; }
    if (quote) { if (char === quote) quote = ""; command += char; continue; }
    if (char === '"' || char === "'") { quote = char; command += char; continue; }
    // `2>&1` and `&>file` send output elsewhere; they join nothing.
    const redirects = char === "&" && (line[i - 1] === ">" || line[i + 1] === ">");
    if (!"|&;\n".includes(char) || redirects) { command += char; continue; }
    const double = (char === "&" || char === "|") && line[i + 1] === char;
    if (double) i++;
    out.push({ command: command.trim(), then: double ? char + char : char });
    command = "";
  }
  out.push({ command: command.trim(), then: "" });
  return out.filter((part) => part.command || part.then !== "\n");
}

/** The command itself, without variables set for it and without what only starts it. */
function bare(command: string): string {
  return command.replace(/^\(\s*/, "").replace(/^(?:env\s+)?(?:\w+=(?:"[^"]*"|'[^']*'|\S*)\s+)+/, "")
    .replace(/^(?:npx|bunx|time|(?:pnpm|yarn|npm)(?:\s+(?:--dir|-C|--filter)\s+\S+)*\s+(?:exec|dlx)|(?:uv|poetry|pipenv)\s+run|bundle\s+exec)\s+(?:--\s+)?/, "")
    .replace(/^(?:pnpm|yarn)(?:\s+(?:--dir|-C|--filter)\s+\S+)*\s+(?=(?:vitest|jest|mocha|playwright)\b)/, "")
    .replace(/^\.?\/?(?:\S*\/)?node_modules\/\.bin\//, "");
}
const runsTests = (command: string) => { const line = bare(command); return RUNNERS.some((runner) => runner.test(line)) && !NOT_A_RUN.test(` ${line}`); };
const setsUp = (command: string) => /^\(?\s*(?:cd|export|source|\.|set|pushd|mkdir)\s/.test(command);

function commandOf(input: unknown): { line: string; background: boolean } | null {
  if (typeof input === "string") return { line: input, background: false };
  if (!input || typeof input !== "object") return null;
  const fields = input as Record<string, unknown>;
  const raw = fields.command ?? fields.cmd ?? fields.CommandLine;
  // `["zsh", "-lc", "<line>"]` runs a shell line: the line is the command.
  const line = typeof raw === "string" ? raw : Array.isArray(raw) && raw.every((arg) => typeof arg === "string")
    ? raw.length === 3 && /(?:^|\/)(?:ba|z)?sh$/.test(raw[0]) && /^-l?c$/.test(raw[1]) ? raw[2] : raw.join(" ") : null;
  return line == null ? null : { line, background: fields.run_in_background === true };
}

/**
 * Whether a call ran a project's tests, and how they ended. The exit of a
 * shell line is the tests' own only when nothing after them can hide it: a
 * pipe, a `;` or a `||` can. Then it says no more than that they ran.
 */
export function testRunOf(call: ToolCall): TestRun["outcome"] | null {
  const command = commandOf(call.input);
  if (!command || command.background || !call.result || call.abandoned) return null;
  const parts = shellParts(command.line.trim());
  const at = parts.findIndex((part) => runsTests(part.command));
  if (at < 0) return null;
  const exit = call.result.exitCode;
  const ok = exit != null ? exit === 0 : !call.result.isError;
  const only = parts.slice(0, at).every((part) => part.then === "&&" && setsUp(part.command));
  const chained = parts.slice(0, -1).every((part) => part.then === "&&");
  if (ok) return chained ? "passed" : "ran";
  return only && at === parts.length - 1 ? "failed" : "ran";
}

/** The files a call edited: its recorded edits, else the file an edit tool was given, for agents that record none. */
function editedPaths(call: ToolCall): string[] {
  if (call.edits?.length) return call.edits.map((edit) => edit.path);
  if (!call.result || (call.toolType !== "file_edit" && call.toolType !== "file_write") || !call.input || typeof call.input !== "object") return [];
  const input = call.input as Record<string, unknown>;
  const path = [input.file_path, input.path, input.Path, input.filePath, input.TargetFile, input.target_file, input.AbsolutePath].find((value) => typeof value === "string" && value);
  return typeof path === "string" ? [path] : [];
}

interface TurnFacts { edited: number; tests: { outcome: TestRun["outcome"]; at?: string } | null; editedAfter: boolean }
// A finished turn is one object for as long as it is shown; only the running one is read again as it grows.
const turnFacts = new WeakMap<Turn, TurnFacts>();
function factsOf(turn: Turn): TurnFacts {
  const cached = turnFacts.get(turn);
  if (cached) return cached;
  const paths = new Set<string>();
  const facts: TurnFacts = { edited: 0, tests: null, editedAfter: false };
  for (const { call } of toolWork(turn.work)) {
    const edited = call.result?.isError ? [] : editedPaths(call);
    for (const path of edited) paths.add(path);
    if (edited.length) facts.editedAfter = true;
    const outcome = testRunOf(call);
    if (!outcome) continue;
    facts.tests = { outcome, at: call.endedTs ?? call.startedTs };
    facts.editedAfter = false;
  }
  facts.edited = paths.size;
  turnFacts.set(turn, facts);
  return facts;
}

function reportOf(turn: Turn): ProgressInput["report"] {
  for (const { call } of toolWork(turn.work).reverse()) {
    if (!/(?:^|__|[./])update_progress$/.test(call.name) || call.result?.isError) continue;
    const input = call.input as Record<string, unknown> | null;
    const { step, step_index: index, step_total: total, status } = input ?? {};
    if (typeof step !== "string" || !step.trim() || typeof index !== "number" || typeof total !== "number") return null;
    // One it called done has no step under way.
    return status === "done" || status === "error" ? null : { step: step.trim(), index, total };
  }
  return null;
}

/**
 * What a conversation itself says of its progress. `phase` is given where the
 * caller knows it better (a tab that waits in its terminal, a phone).
 */
export function progressInput(transcript: Pick<Transcript, "turns" | "pendingAsks" | "terminalPrompt">, state: { working: boolean; now: number; phase?: ProgressPhase }): ProgressInput | null {
  const { turns } = transcript;
  let last = turns.at(-1);
  // A line said after a turn ended opens a turn of nobody's: the one before it says how things stand.
  if (last && !last.completed && !last.prompt && !state.working) last = turns.filter((turn) => turn.completed).at(-1) ?? last;
  if (!last) return null;
  const status = last.completed?.status;
  const phase = state.phase ?? (transcript.pendingAsks.length || transcript.terminalPrompt ? "waiting" : state.working ? "working"
    : !last.completed || status === "aborted" ? "stopped" : status === "ok" ? "ended" : "failed");

  let tests: TestRun | null = null;
  let edited = false;
  for (let i = turns.length - 1; i >= 0 && !tests; i--) {
    const facts = factsOf(turns[i]);
    if (facts.tests) tests = { ...facts.tests, ...(edited || facts.editedAfter ? { edited: true } : {}) };
    else edited ||= facts.edited > 0;
  }
  return {
    phase,
    now: state.now,
    endedAt: last.completed?.ts,
    steps: conversationSteps(turns),
    report: reportOf(last),
    focus: extractTurnFocus(last.work)?.focus || undefined,
    files: factsOf(last).edited,
    tests,
  };
}
