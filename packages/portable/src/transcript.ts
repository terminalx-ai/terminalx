import type { AgentEvent, BackgroundTask, BotMessage, FileEdit, FileRef, Goal, HandoffNote, HeldQueue, Payload, PermissionOption, Question, RecoveryKind, ScreenPrompt, ToolResult, Usage } from "./events";
import { contextMaxForUsage } from "./events";
import { shellRecord, withoutHarnessBlocks, type ShellRecord } from "./harnessText";
import { compactionOperationKey, emptyCompactionLifecycle, reduceCompactionLifecycle, type CompactionLifecycle, type CompactionOperation } from "./compactionLifecycle";
import { BackgroundTaskReplay } from "./backgroundTasks";
import { nativeApproval } from "./nativeApproval";
import { cacheHeldQueueForSnapshot, EMPTY_HELD_QUEUE, stepHeldQueue } from "./heldQueue";
import { cacheRecoveryForSnapshot, RECOVERY_PROMPT, stepRecovery } from "./recovery";

export { backgroundTaskReport } from "./backgroundTasks";
export * from "./swarmLinks";

/** Turns an event log into the platform-neutral transcript model. */
export interface ToolCall {
  callId: string;
  name: string;
  toolType: string;
  input: unknown;
  title?: string;
  result?: ToolResult;
  edits?: FileEdit[];
  abandoned?: boolean;
  seq: number;
  subagent?: { id: string; label?: string };
  /** When the call started and when its result came: a command's row says how long it ran. */
  startedTs?: string;
  endedTs?: string;
}

/**
 * The latest time the agent was seen working in a turn, from its own items'
 * timestamps. A failed or stopped turn's end stamp is when its end was noticed,
 * which can be hours after the agent last did anything (a runtime restart after
 * the machine slept); this is when it actually stopped working.
 */
export function lastActivityTs(work: readonly WorkItem[]): string | undefined {
  let latest: string | undefined;
  let latestMs = -Infinity;
  const consider = (iso: string | undefined) => {
    const ms = iso ? Date.parse(iso) : NaN;
    if (Number.isFinite(ms) && ms > latestMs) {
      latestMs = ms;
      latest = iso;
    }
  };
  for (const item of work) {
    if (item.kind === "text") consider(item.messageTs);
    else if (item.kind === "tool") consider(item.call.endedTs ?? item.call.startedTs);
    else if (item.kind === "tool_group") for (const call of item.calls) consider(call.endedTs ?? call.startedTs);
  }
  return latest;
}

/**
 * What a turn saved as failed says when a stop signal (SIGHUP, SIGINT, SIGTERM: 129, 130, 143) ended its agent,
 * which is a stop, not a failure. The runtime records such a turn as stopped now (src-tauri `structured_chat`).
 */
const STOP_SIGNAL_EXIT = /^provider exited \((?:129|130|143)\)(?::|$)/;

/** How the cloud runtime's "this turn ended with the restart" notice begins (src-tauri `cloud_agents`). */
const RUNTIME_RESTARTED_NOTICE = "The workspace runtime restarted";
/** How the line a stopped session ends with begins: `SESSION_CLOSED_MESSAGE` in src-tauri/src/recovery.rs. */
const SESSION_CLOSED_NOTICE = "Session closed.";

/**
 * How Claude Code begins a compaction's summary. Logs from before #524 hold
 * that summary as a prompt, straight after the compaction it belongs to.
 */
const COMPACTION_SUMMARY_OPENING = "This session is being continued from a previous conversation that ran out of context.";

/** What became of a message of the reader's on its way to the agent (#722). */
export interface Delivery {
  /** Not typed yet: the agent's input box holds something else. */
  inputOccupied?: boolean;
  /** What holds it up is a question the agent drew in place of its input box, not text in it (PRO-462). */
  inputChoice?: boolean;
  /** The agent dropped its turn before answering it, and took another prompt in its place. */
  replaced?: boolean;
  /** Stopped while it waited on the agent's input box: never typed. */
  withdrawn?: boolean;
  /** Delivery may have happened, but the connection lost its acknowledgement. */
  unconfirmed?: boolean;
  /** What was sent, when the agent received something else; `text` is then what it received. */
  sent?: string;
}

export type WorkItem =
  | { kind: "tool"; call: ToolCall; key: string }
  | { kind: "tool_group"; name: string; calls: ToolCall[]; key: string }
  | { kind: "text"; text: string; key: string; seq: number; messageTs?: string }
  /** `durationMs`: from the turn's previous event to this one, how long the agent thought, where the log's times say. */
  | { kind: "reasoning"; text: string; key: string; seq: number; durationMs?: number }
  | ({ kind: "queued"; baseline?: string; author?: { userId: string; displayName: string }; bot?: BotMessage; text: string; key: string; seq: number; ts?: string; messageTs?: string; images?: { url: string; name?: string }[]; files?: FileRef[] } & Delivery)
  /** A queued message the agent took mid-turn (#551): the reader's own words, where the agent read them. */
  | ({ kind: "message"; baseline?: string; author?: { userId: string; displayName: string }; bot?: BotMessage; text: string; key: string; seq: number; ts?: string; messageTs?: string; images?: { url: string; name?: string }[]; files?: FileRef[] } & Delivery)
  /** `handoff`: the hand-off a line in a bot's chat is about (PRO-539); `ts`: when it was said. */
  | { kind: "status"; text: string; initiatingPrompt?: string; handoff?: HandoffNote; ts?: string; key: string; seq: number }
  /** `detail`: the agent's (or its launch's) own words under the error (#667). */
  | { kind: "error"; text: string; detail?: string; key: string; seq: number }
  | { kind: "compaction"; preTokens?: number; postTokens?: number; summary?: string; lifecycle?: CompactionOperation; uncertain?: boolean; key: string; seq: number }
  | { kind: "retry"; attempt: number; maxRetries: number; reason?: string; key: string; seq: number }
  | { kind: "subagent"; agentId: string; label?: string; done: boolean; key: string; seq: number }
  | { kind: "decision"; label: string; allowed: boolean; automatic: boolean; toolName?: string; detail?: string; ts?: string; lapsed?: boolean; key: string; seq: number }
  /** Pictures a tool made (an image generator's output), shown even when the tool calls fold. */
  | { kind: "media"; paths: string[]; key: string; seq: number }
  /**
   * A command the reader ran through Claude Code's `!` shell passthrough
   * (#1294): not a prompt, and nothing the agent did. `command` is absent when
   * only its output is on record; `done` once that output came. Empty output
   * is "".
   */
  | { kind: "shell"; command?: string; stdout: string; stderr: string; exitCode?: number; done: boolean; author?: { userId: string; displayName: string }; key: string; seq: number; ts?: string }
  /** A background task or shell pane cancelled by the reader from the UI, with its captured trace. */
  | { kind: "background_task_cancelled"; taskId: string; label: string; taskKind?: string; command?: string; cwd?: string; output?: string; outputFile?: string; key: string; seq: number; ts?: string };

export interface Turn {
  key: string;
  seq: number;
  checkpointSeq?: number;
  /** Time of the event that opened this turn, even without a prompt or completion. */
  ts: string;
  prompt?: { baseline?: string; author?: { userId: string; displayName: string }; bot?: BotMessage; text: string; images?: { url: string; name?: string }[]; files?: FileRef[]; ts: string; messageTs?: string; seq: number } & Delivery;
  work: WorkItem[];
  finalText?: string;
  /** Under a failed turn's `finalText`: the agent's last line, when it exited before it ever worked (#667). */
  detail?: string;
  completed?: { seq?: number; status: string; durationMs?: number; ts: string; head?: string };
  usage?: Usage;
  agent?: string;
  model?: string;
  /**
   * The settings the app last recorded a change to before the turn ended
   * (PRO-379). A key is absent when no change to it came before the turn;
   * `Transcript.changedSettings` says whether one came later.
   */
  settings?: { effort?: string; permissionMode?: string };
  toolCount: number;
  editedFiles: number;
  live: boolean;
}

/** Whether a restart of the cloud workspace's runtime cut this turn off, and nothing has been said in it since. */
export function cutOffByRestart(turn: Turn | null | undefined): boolean {
  const last = turn?.work.at(-1);
  return !turn?.completed && last?.kind === "status" && last.text.startsWith(RUNTIME_RESTARTED_NOTICE);
}

const STEP_TOOL_NAMES = new Set(["update_steps", "TodoWrite", "update_plan", "plan"]);
const FOCUS_TOOL_NAMES = new Set(["update_focus"]);

function normalizeToolName(name: string): string {
  const trimmed = name.trim();
  const idx = trimmed.lastIndexOf("__");
  const base = idx >= 0 ? trimmed.slice(idx + 2) : trimmed;
  return base.replace(/^Run\s+/i, "");
}

export function isStepListToolName(name: string): boolean {
  return STEP_TOOL_NAMES.has(normalizeToolName(name));
}

export function isFocusToolName(name: string): boolean {
  return FOCUS_TOOL_NAMES.has(normalizeToolName(name));
}

// Transcript snapshots reuse immutable turns. Keep only the relevant events
// for interrupted turns so streaming a follow-up never recopies long tool logs.
const priorStepEvents = new WeakMap<Turn, WorkItem[]>();

/** The calls of a turn that carry steps or tasks. */
export function checklistEvents(turn: Turn): WorkItem[] {
  const cached = priorStepEvents.get(turn);
  if (cached) return cached;
  const relevant = (call: ToolCall) => call.name === "TaskCreate" || call.name === "TaskUpdate" || isStepListToolName(call.name);
  const events = turn.work.filter(item => item.kind === "tool" ? relevant(item.call)
    : item.kind === "tool_group" && item.calls.some(relevant));
  priorStepEvents.set(turn, events);
  return events;
}

/**
 * A follow-up can interrupt an agent before it publishes its next checklist.
 * Reuse only the unfinished plan from this run. Each new snapshot supersedes
 * the old one, while incremental TaskUpdate calls still need the TaskCreate IDs.
 * Keep the history and tool counts of both turns untouched.
 */
export function stepsForLiveTurn<T extends { items: readonly { status: string }[] }>(
  turns: readonly Turn[],
  extract: (work: WorkItem[]) => T | null,
): T | null {
  const current = turns.at(-1);
  if (!current?.live) return null;
  if (!current.prompt || current.prompt.bot || current.prompt.replaced || current.prompt.withdrawn) return extract(current.work);
  const earlier: WorkItem[][] = [];
  for (let i = turns.length - 2; i >= 0; i--) {
    const previous = turns[i];
    if (previous.completed && previous.completed.status !== "aborted") break;
    if (previous.agent !== current.agent || previous.prompt?.bot) break;
    const events = checklistEvents(previous);
    if (events.length) earlier.push(events);
    if (!previous.prompt) break;
  }
  if (!earlier.length) return extract(current.work);
  const work = earlier.reverse().flat();
  const previous = extract(work);
  if (!previous?.items.some((step) => step.status === "in_progress" || step.status === "pending")) return extract(current.work);
  const updates = checklistEvents(current);
  return updates.length ? extract(work.concat(updates)) : previous;
}

export interface PendingAsk {
  requestId: string;
  toolUseId: string;
  seq: number;
  kind: "permission" | "questions";
  toolName?: string;
  title?: string;
  /** The agent's own words about the call. */
  description?: string;
  /** Why the card is up, in TerminalX's words (#775). */
  reason?: string;
  /** Sub-agent id from the hook payload (`agent_id`). */
  agentId?: string;
  /** Sub-agent type/name from the hook payload (`agent_type`). */
  agentType?: string;
  cwd?: string;
  input?: unknown;
  /** What a native Codex approval asks for besides its command, if anything (nativeApproval.ts). A card has to say it. */
  more?: Record<string, unknown>;
  options?: PermissionOption[];
  questions?: Question[];
}

/**
 * A question card's state, by position: question index → the indices of its
 * chosen options, in the order they were picked. Positions, not labels, so a
 * label holding ", ", or two equal labels or questions, stay distinct (#703).
 */
export type QuestionChoices = Readonly<Record<number, readonly number[]>>;

/** One option tapped: a single-select question keeps only it, a multi-select one adds it or takes it back. */
export function toggleQuestionChoice(chosen: QuestionChoices, question: number, option: number, multi: boolean): QuestionChoices {
  const current = chosen[question] ?? [];
  const next = !multi ? [option] : current.includes(option) ? current.filter((index) => index !== option) : [...current, option];
  return { ...chosen, [question]: next };
}

/**
 * What Answer sends, in the agent's format: each question's text to its
 * answer. A typed answer wins over the chosen options; chosen labels are
 * joined with ", " in the order picked; a question left unanswered is left
 * out. Every card, on the desktop and on a phone, sends exactly this, so the
 * agent reads the same thing from either. Skip sends `{}`.
 */
export function questionAnswers(questions: readonly Question[], chosen: QuestionChoices, typed: Readonly<Record<number, string>>): Record<string, string> {
  const answers: Record<string, string> = {};
  questions.forEach((question, index) => {
    const value = typed[index]?.trim() || (chosen[index] ?? []).map((option) => question.options[option]?.label).filter((label) => label !== undefined).join(", ");
    if (value) answers[question.question] = value;
  });
  return answers;
}

/**
 * The message a late answer goes to the agent as: its tool call is over, so the answer has to name the question.
 * `answers` is what {@link questionAnswers} makes of the card.
 */
export function lateAnswer(answers: Readonly<Record<string, string>>): string {
  const given = Object.entries(answers).map(([question, answer]) => `“${question}”: ${answer}`);
  return given.length === 1 ? `My answer to your earlier question ${given[0]}` : `My answers to your earlier questions:\n${given.map((line) => `- ${line}`).join("\n")}`;
}

/** A question card's label. */
export function questionsLabel(count: number): string {
  return count > 1 ? `${count} questions` : "Question";
}

export interface Transcript {
  goal?: Goal;
  turns: Turn[];
  pendingAsks: PendingAsk[];
  /**
   * The last question the agent stopped waiting for: nobody answered in time, or a restart ended its wait. Nobody
   * wrote since, so an answer still helps, as a message ({@link lateAnswer}). Never a permission: one that lapsed is a no.
   */
  lateQuestion?: PendingAsk;
  tasks: BackgroundTask[];
  contextUsed?: number;
  contextMax?: number;
  /** The full id of the model the agent last said it ran; what an alias came to. */
  model?: string;
  compacting: boolean;
  retry?: { attempt: number; maxRetries: number; reason?: string };
  modelRequestOpen: boolean;
  workingSince?: number;
  authFailed: boolean;
  rateLimit?: { status?: string; resetsAt?: number; window?: string };
  /** A question the agent's CLI drew in its own terminal and is stopped on (PRO-460). */
  terminalPrompt?: ScreenPrompt;
  usageWindows?: Record<string, { utilization: number; resetsAt: number }>;
  codexUsage?: { usedPercent: number; resetsAt: number; windowMins: number; plan?: string };
  /** Settings the app recorded a change to somewhere in this transcript: a turn without its own record of one ran before it. */
  changedSettings?: { effort?: boolean; permissionMode?: boolean };
}

const GROUPABLE = new Set(["Read", "Glob", "Grep", "LS", "Edit", "Write", "MultiEdit", "Bash", "shell", "apply_patch"]);
/**
 * What Autopilot adds to a message to tell the agent how its work is handed
 * over (`author_brief` in src-tauri/src/issue_pipeline/prompts.rs, whose test
 * holds these two lines to its text). It is for the agent: the reader's bubble
 * shows what they wrote.
 */
const AUTHOR_BRIEF_START = "---\n\nTerminalX carries this work on from here.";
const AUTHOR_BRIEF_END = "when the project has nothing to run.";

export function withoutAuthorBrief(text: string): string {
  let rest = text;
  // More than one: a handed over chat quotes the one it had.
  for (;;) {
    const start = rest.indexOf(AUTHOR_BRIEF_START);
    const end = start < 0 ? -1 : rest.indexOf(AUTHOR_BRIEF_END, start);
    // Sent by itself, it is the whole message.
    if (end < 0) return rest || text;
    rest = [rest.slice(0, start).trimEnd(), rest.slice(end + AUTHOR_BRIEF_END.length).trim()].filter(Boolean).join("\n\n");
  }
}

const STATUS_FENCE = "terminalx-status";
const STATUS_CACHE_MIN_LEN = 4096;
const STATUS_CACHE_MAX_ENTRIES = 4;

interface StatusScanCheckpoint {
  text: string;
  /** Start of the final (possibly incomplete) line in `text`; all lines before this offset are immutable. */
  scanPos: number;
  inOther: { char: "`" | "~"; len: number } | null;
  inStatusLen: number;
  segStart: number | null;
  keptSpans: ReadonlyArray<[number, number] | null>;
  removed: boolean;
  hasCr: boolean;
  hasCrLf: boolean;
  lastStreaming: boolean;
  lastResult: string;
}

const statusScanCache: StatusScanCheckpoint[] = [];

function isPotentialTrailingStatusFence(text: string): boolean {
  const lineStart = text.lastIndexOf("\n") + 1;
  let lineEnd = text.length;
  if (lineEnd > lineStart && text.charCodeAt(lineEnd - 1) === 13) lineEnd--;
  let p = lineStart;
  const maxIndent = Math.min(lineEnd, lineStart + 3);
  while (p < maxIndent && text.charCodeAt(p) === 32) p++;
  if (p + 3 > lineEnd) return false;
  if (text.charCodeAt(p) !== 96 || text.charCodeAt(p + 1) !== 96 || text.charCodeAt(p + 2) !== 96) {
    return false;
  }
  p += 3;
  while (p < lineEnd && text.charCodeAt(p) === 96) p++;
  // CommonMark §4.5: backtick info strings cannot contain backticks.
  for (let k = p; k < lineEnd; k++) {
    if (text.charCodeAt(k) === 96) return false;
  }
  const lower = text.slice(p, lineEnd).trim().toLowerCase();
  return lower === "" || STATUS_FENCE.startsWith(lower);
}

/**
 * Case-insensitive search for `"terminalx-status"` using the case-less `"-"`
 * separator so V8 scans with SIMD `indexOf` instead of a full-string `/i` regex.
 */
function hasStatusKeyword(text: string): boolean {
  const len = text.length;
  let pos = 9;
  while (pos < len) {
    const dash = text.indexOf("-", pos);
    if (dash < 0 || dash + 7 > len) return false;
    if (
      (text.charCodeAt(dash - 1) | 32) === 120 &&
      (text.charCodeAt(dash + 1) | 32) === 115 &&
      text.slice(dash - 9, dash + 7).toLowerCase() === STATUS_FENCE
    ) {
      return true;
    }
    pos = dash + 1;
  }
  return false;
}

function isBlankLineInRange(text: string, start: number, end: number): boolean {
  if (end > start && text.charCodeAt(end - 1) === 13) end--;
  for (let i = start; i < end; i++) {
    const c = text.charCodeAt(i);
    if (c === 32 || c === 9) continue;
    if (c > 127 && /\s/.test(text[i])) continue;
    return false;
  }
  return true;
}

function trimBlankBoundarySpan(text: string, spanStart: number, spanEnd: number, trimStart: boolean, trimEnd: boolean): [number, number] | null {
  let start = spanStart;
  let end = spanEnd;
  if (trimStart) {
    for (;;) {
      const nl = text.indexOf("\n", start);
      const lineEnd = nl < 0 || nl > end ? end : nl;
      if (!isBlankLineInRange(text, start, lineEnd)) break;
      if (nl < 0 || nl >= end) return null;
      start = nl + 1;
    }
  }
  if (trimEnd) {
    for (;;) {
      const prevNl = end > start ? text.lastIndexOf("\n", end - 1) : -1;
      const lineStart = prevNl < start ? start : prevNl + 1;
      if (!isBlankLineInRange(text, lineStart, end)) break;
      if (lineStart === start) return null;
      end = lineStart - 1;
    }
  }
  return [start, end];
}

function storeStatusCheckpoint(entry: StatusScanCheckpoint, replaceIndex: number): void {
  if (replaceIndex >= 0) {
    statusScanCache.splice(replaceIndex, 1);
  } else if (statusScanCache.length >= STATUS_CACHE_MAX_ENTRIES) {
    statusScanCache.pop();
  }
  statusScanCache.unshift(entry);
}

/**
 * Hide Autopilot's `terminalx-status` reply block from chat display, matching
 * how `withoutAuthorBrief` hides its prompt instructions. A status block quoted
 * inside another fenced block or indented code block is left alone. While
 * `streaming`, a trailing fence line that could still become `terminalx-status`
 * is withheld so the block never flickers into view.
 */
export function withoutStatusBlock(text: string, options?: { streaming?: boolean }): string {
  const len = text.length;
  const streaming = options?.streaming === true;

  // Check if `text` is an exact hit or verified append-only continuation of a cached stream.
  let cached: StatusScanCheckpoint | null = null;
  let cachedIndex = -1;
  if (len >= STATUS_CACHE_MIN_LEN) {
    for (let idx = 0; idx < statusScanCache.length; idx++) {
      const entry = statusScanCache[idx];
      if (text === entry.text) {
        if (entry.lastStreaming === streaming) return entry.lastResult;
        cached = entry;
        cachedIndex = idx;
        break;
      }
      if (len >= entry.text.length && text.slice(0, entry.text.length) === entry.text) {
        cached = entry;
        cachedIndex = idx;
        break;
      }
    }
  }

  let startPos = 0;
  let inOther: { char: "`" | "~"; len: number } | null = null;
  let inStatusLen = 0;
  let segStart: number | null = 0;
  let keptSpans: Array<[number, number] | null> = [];
  let keptSpansOwned = true;
  let removed = false;
  let hasCr = false;
  let hasCrLf = false;

  if (cached) {
    startPos = cached.scanPos;
    inOther = cached.inOther;
    inStatusLen = cached.inStatusLen;
    segStart = cached.segStart;
    keptSpans = cached.keptSpans as Array<[number, number] | null>;
    keptSpansOwned = false;
    removed = cached.removed;
    hasCr = cached.hasCr;
    hasCrLf = cached.hasCrLf;
  } else {
    // Fast cold path for short or one-off replies: skip scanning when no status block is possible.
    if (len < STATUS_CACHE_MIN_LEN) {
      const firstTick = text.indexOf("```");
      if (firstTick < 0) return text;
      const hasTrailingCandidate = streaming && isPotentialTrailingStatusFence(text);
      if (!hasTrailingCandidate && !hasStatusKeyword(text)) return text;
    }
  }

  const lastNl = text.lastIndexOf("\n");
  const lastLineStart = lastNl + 1;
  const shouldCache = len >= STATUS_CACHE_MIN_LEN;

  // Track CR/CRLF in complete lines `[startPos, lastLineStart)` for the checkpoint,
  // and in the trailing line `[lastLineStart, len)` for this call's output.
  if (!hasCr && startPos < lastLineStart) {
    const crAt = text.indexOf("\r", startPos);
    if (crAt >= 0 && crAt < lastLineStart) hasCr = true;
  }
  if (hasCr && !hasCrLf && startPos < lastLineStart) {
    const crlfAt = text.indexOf("\r\n", startPos);
    if (crlfAt >= 0 && crlfAt < lastLineStart) hasCrLf = true;
  }

  let pos = startPos;
  let nextTick = text.indexOf("```", pos);
  let nextTilde = text.indexOf("~~~", pos);

  // Checkpoint state captured right before the incomplete final line (`lastLineStart`).
  let checkpointCaptured = false;
  let cpInOther: { char: "`" | "~"; len: number } | null = null;
  let cpInStatusLen = 0;
  let cpSegStart: number | null = 0;
  let cpKeptSpans: ReadonlyArray<[number, number] | null> = [];
  let cpRemoved = false;

  const captureCheckpoint = () => {
    checkpointCaptured = true;
    cpInOther = inOther;
    cpInStatusLen = inStatusLen;
    cpSegStart = segStart;
    cpKeptSpans = keptSpansOwned ? keptSpans.slice() : keptSpans;
    cpRemoved = removed;
  };

  while (pos < len) {
    let hit: number;
    if (inStatusLen > 0) {
      if (nextTick < 0) break;
      hit = nextTick;
    } else if (inOther) {
      hit = inOther.char === "`" ? nextTick : nextTilde;
      if (hit < 0) break;
    } else {
      if (nextTick < 0 && nextTilde < 0) break;
      hit = nextTick < 0 ? nextTilde : nextTilde < 0 ? nextTick : Math.min(nextTick, nextTilde);
    }

    const ls = hit === 0 ? 0 : text.lastIndexOf("\n", hit - 1) + 1;
    if (!checkpointCaptured && ls >= lastLineStart) {
      captureCheckpoint();
    }

    const nl = text.indexOf("\n", hit);
    const rawEnd = nl < 0 ? len : nl;
    const lineEnd = rawEnd > ls && text.charCodeAt(rawEnd - 1) === 13 ? rawEnd - 1 : rawEnd;
    const isLastLine = nl < 0;
    const line = text.slice(ls, lineEnd);

    pos = nl < 0 ? len : nl + 1;
    if (nextTick >= 0 && nextTick < pos) nextTick = pos < len ? text.indexOf("```", pos) : -1;
    if (nextTilde >= 0 && nextTilde < pos) nextTilde = pos < len ? text.indexOf("~~~", pos) : -1;

    if (inStatusLen > 0) {
      const close = /^ {0,3}(`{3,})[ \t]*$/.exec(line);
      if (close && close[1].length >= inStatusLen) {
        inStatusLen = 0;
        segStart = nl < 0 ? null : nl + 1;
      }
      continue;
    }

    if (inOther) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1][0] === inOther.char && close[1].length >= inOther.len) {
        inOther = null;
      }
      continue;
    }

    const open = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/.exec(line);
    if (open) {
      const marker = open[1];
      // CommonMark §4.5: a backtick code fence's info string cannot contain backticks,
      // so a line starting with a triple-backtick inline code span is prose, not a fence.
      if (marker[0] === "`" && open[2].includes("`")) {
        continue;
      }
      const info = open[2].trim();
      if (marker[0] === "`") {
        const lower = info.toLowerCase();
        if (lower === STATUS_FENCE) {
          if (!keptSpansOwned) {
            keptSpans = keptSpans.slice();
            keptSpansOwned = true;
          }
          keptSpans.push(segStart !== null && ls > segStart ? [segStart, ls - 1] : null);
          segStart = null;
          inStatusLen = marker.length;
          removed = true;
          continue;
        }
        if (streaming && isLastLine && (lower === "" || STATUS_FENCE.startsWith(lower))) {
          if (!keptSpansOwned) {
            keptSpans = keptSpans.slice();
            keptSpansOwned = true;
          }
          keptSpans.push(segStart !== null && ls > segStart ? [segStart, ls - 1] : null);
          segStart = null;
          removed = true;
          break;
        }
      }
      inOther = { char: marker[0] as "`" | "~", len: marker.length };
    }
  }

  if (!checkpointCaptured) {
    captureCheckpoint();
  }

  let result = text;
  if (removed) {
    const finalSpans: Array<[number, number] | null> = [
      ...keptSpans,
      segStart !== null ? [segStart, len] : null,
    ];
    const totalHasCr = hasCr || (lastLineStart < len && text.indexOf("\r", lastLineStart) >= 0);
    const eol = hasCrLf ? "\r\n" : "\n";
    const cleaned: string[] = [];
    for (let i = 0; i < finalSpans.length; i++) {
      const span = finalSpans[i];
      if (!span) continue;
      const trimmed = trimBlankBoundarySpan(text, span[0], span[1], i > 0, i < finalSpans.length - 1);
      if (!trimmed) continue;
      let part = text.slice(trimmed[0], trimmed[1]);
      if (totalHasCr) {
        part = part.replace(/\r(?=\n|$)/g, "");
        if (eol === "\r\n") part = part.replace(/\n/g, "\r\n");
      }
      cleaned.push(part);
    }
    result = cleaned.join(`${eol}${eol}`);
  }

  if (shouldCache) {
    storeStatusCheckpoint(
      {
        text,
        scanPos: lastLineStart,
        inOther: cpInOther,
        inStatusLen: cpInStatusLen,
        segStart: cpSegStart,
        keptSpans: cpKeptSpans,
        removed: cpRemoved,
        hasCr,
        hasCrLf,
        lastStreaming: streaming,
        lastResult: result,
      },
      cachedIndex,
    );
  }

  return result;
}

const EFFECTIVE_USER_PREFIX = "[TerminalX Effective User v1] ";

function hasNonEmptyToolInput(input: unknown): boolean {
  if (input == null) return false;
  if (typeof input === "string") return input.trim().length > 0;
  if (Array.isArray(input)) return input.length > 0;
  if (typeof input === "object") {
    const entries = Object.values(input as Record<string, unknown>);
    return entries.some((value) => value != null && value !== "");
  }
  return true;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Merge repeated start payloads for one tool call without wiping populated fields like `description`. */
function mergeToolInput(existing: unknown, incoming: unknown): unknown {
  if (!hasNonEmptyToolInput(incoming)) return existing;
  if (!hasNonEmptyToolInput(existing)) return incoming;
  if (isPlainObject(existing) && isPlainObject(incoming)) {
    const merged: Record<string, unknown> = { ...existing };
    for (const [key, value] of Object.entries(incoming)) {
      if (value != null && value !== "") {
        merged[key] = value;
      }
    }
    return merged;
  }
  return incoming;
}

const SHELL_CD_PREFIX_RE = /^(?:cd\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s*(?:&&|;)\s*)+/;

function stripShellCdPrefix(target: string): string {
  return target.trim().replace(SHELL_CD_PREFIX_RE, "").trim();
}

/**
 * Whether an incoming `tool_call_started` with the same `callId` describes the same
 * invocation (empty -> populated streaming update, prefix growth, or enriched metadata)
 * rather than a distinct command/target colliding on a reused `callId`.
 */
function isSameToolCallTarget(existing: ToolCall, incomingInput: unknown, incomingName: string): boolean {
  const existingTarget = callTarget(existing)?.trim() ?? "";
  const incomingTarget = callTarget({ ...existing, name: incomingName || existing.name, input: incomingInput })?.trim() ?? "";
  if (!existingTarget || !incomingTarget) return true;
  if (existingTarget === incomingTarget) return true;
  const cleanExisting = stripShellCdPrefix(existingTarget);
  const cleanIncoming = stripShellCdPrefix(incomingTarget);
  if (cleanExisting && cleanIncoming && cleanExisting === cleanIncoming) return true;
  if (existing.result) return false;
  if (incomingTarget.startsWith(existingTarget) || existingTarget.startsWith(incomingTarget)) return true;
  if (cleanExisting && cleanIncoming && (cleanIncoming.startsWith(cleanExisting) || cleanExisting.startsWith(cleanIncoming))) {
    return true;
  }
  return false;
}

function visibleUserText(text: string): string {
  if (!text.startsWith(EFFECTIVE_USER_PREFIX)) return text;
  const lineEnd = text.indexOf("\n", EFFECTIVE_USER_PREFIX.length);
  if (lineEnd < 0) return text;
  try {
    const envelope = JSON.parse(text.slice(EFFECTIVE_USER_PREFIX.length, lineEnd)) as { authority?: unknown; userId?: unknown };
    if (envelope.authority === "host" && typeof envelope.userId === "string" && envelope.userId.length > 0) {
      return text.slice(lineEnd + 1);
    }
  } catch {
    // A user can type the prefix literally; only hide a structured envelope.
  }
  return text;
}

/** Lift the queued message published under `seq` out of the turn it is a note in, and say where it was. */
function pullQueued(turns: Turn[], seq: number): { item: Extract<WorkItem, { kind: "queued" }>; turn: Turn; at: number } | undefined {
  for (let index = turns.length - 1; index >= 0; index--) {
    const work = turns[index].work;
    const at = work.findIndex((item) => item.kind === "queued" && item.seq === seq);
    if (at < 0) continue;
    const [item] = work.splice(at, 1);
    return item.kind === "queued" ? { item, turn: turns[index], at } : undefined;
  }
  return undefined;
}

/**
 * Take a message out of where it was drawn, for the turn it was in fact the
 * prompt of; a `turn_started` naming its seq says so (the message itself is
 * published once, when it is sent). Returns it with the turn it came from.
 *
 * A queued message is a note in the turn it was queued behind: the agent held
 * it until that turn was over and then took it as its next prompt, or it was
 * typed again as one when the reader sent it now. One the agent took mid-turn
 * has a `prompt_absorbed` instead (#551), and stays in its turn as a message
 * unless a later `turn_started` explicitly names it as that turn's prompt.
 *
 * A message drawn as a turn's prompt can be taken too (#540). It was sent
 * while the agent was busy on a turn of its own that the app had not heard
 * of, and what the agent did before taking it was drawn under it.
 */
function takeMessage(turns: Turn[], seq: number): { prompt: NonNullable<Turn["prompt"]>; from: Turn; at?: number } | undefined {
  for (let index = turns.length - 1; index >= 0; index--) {
    const turn = turns[index];
    if (turn.prompt?.seq !== seq) continue;
    const prompt = turn.prompt;
    turn.prompt = undefined;
    return { prompt, from: turn };
  }
  const found = findMessage(turns, seq);
  if (!found) return undefined;
  const { turn, at } = found;
  if (at == null) return undefined;
  const [item] = turn.work.splice(at, 1);
  if (item.kind !== "queued" && item.kind !== "message") return undefined;
  const { inputOccupied, inputChoice, replaced, withdrawn, unconfirmed, sent } = item;
  return { prompt: { baseline: item.baseline, author: item.author, ...(item.bot ? { bot: item.bot } : {}), text: item.text, images: item.images, files: item.files, ts: item.ts ?? "", messageTs: item.messageTs, seq: item.seq, inputOccupied, inputChoice, replaced, withdrawn, unconfirmed, sent }, from: turn, at };
}

/** Where the reader's message published under `seq` is drawn now: a turn's prompt (no `at`), or a note at `at` in a turn's work. */
function findMessage(turns: Turn[], seq: number): { turn: Turn; at?: number } | undefined {
  for (let index = turns.length - 1; index >= 0; index--) {
    const turn = turns[index];
    if (turn.prompt?.seq === seq) return { turn };
    const at = turn.work.findIndex((work) => (work.kind === "queued" || work.kind === "message") && work.seq === seq);
    if (at >= 0) return { turn, at };
  }
  return undefined;
}

/** Whether an event belongs to `conversation`, given the conversation marker it comes under (`conversationEvents`). */
function inConversation(event: AgentEvent, under: string | null, conversation: string | null): boolean {
  if (event.payload.type === "conversation") return false;
  if (event.payload.type === "context_compaction_lifecycle") return event.payload.evidence.scope.conversationId === conversation;
  return under === conversation;
}

/**
 * The events of one of a tab's conversations (#437).
 *
 * A tab follows its terminal: when another agent is started there, or the
 * same agent on something new, the tab moves on to another conversation and
 * keeps the ones before. They share the tab's log, each after its own
 * `conversation` marker; `conversation` is the marker wanted, `null` for the
 * one the tab began with (whose events come before any marker). A
 * conversation that was left and picked up again is all of its stretches.
 *
 * Scoped lifecycle corrections can arrive after a later conversation's
 * marker. Their explicit scope takes precedence over positional membership.
 */
export function conversationEvents(events: AgentEvent[], conversation: string | null): AgentEvent[] {
  if (!events.some((event) => event.payload.type === "conversation" || event.payload.type === "context_compaction_lifecycle")) return conversation === null ? events : [];
  const own: AgentEvent[] = [];
  let under: string | null = null;
  for (const event of events) {
    if (event.payload.type === "conversation") under = event.payload.id ?? null;
    else if (inConversation(event, under, conversation)) own.push(event);
  }
  return own;
}

type CompactionRow = Extract<WorkItem, { kind: "compaction" }>;
type SubagentRow = Extract<WorkItem, { kind: "subagent" }>;

interface CallLocation {
  turn: Turn | undefined;
  /** Last known index in `turn.work` for O(1) copy-on-write replacement. */
  index: number;
  /** Trimmed `payload.callId` under which this call was registered in `calls`. */
  rawCallId: string;
}

interface TurnGroupCache {
  /** Grouped work for `turn.work[0 .. syncedLen - 1]` without abandoned/override overlays. */
  grouped: WorkItem[];
  /** Starting index in `turn.work` for each entry in `grouped`. */
  rawStart: number[];
  /** Number of raw `turn.work` items covered by `grouped` at the last sync. */
  syncedLen: number;
  /** Lowest index in `turn.work` changed since the last sync, or `Infinity` when clean. */
  dirtyFrom: number;
}

/** A turn as last handed out, and what it was built from. */
interface Shown {
  version: number;
  live: boolean;
  /** Its calls with no result were drawn as abandoned: nothing is running. */
  abandoned: boolean;
  /** Its compaction rows' lifecycles, as continuity left them, where they differ from the rows' own. */
  overrides: Map<CompactionRow, CompactionOperation> | undefined;
  turn: Turn;
}

const sameOverrides = (a: Map<CompactionRow, CompactionOperation> | undefined, b: Map<CompactionRow, CompactionOperation> | undefined) =>
  a === b || (!!a && !!b && a.size === b.size && [...a].every(([row, operation]) => b.get(row) === operation));

/**
 * A transcript kept up to date one event at a time (#727). `buildTranscript`
 * is this over a whole log.
 *
 * Fed only what was appended, a long conversation costs about as much per
 * event as a short one. A `snapshot` is immutable, and the next one reuses
 * every turn that nothing has changed since, so a memoised row for an
 * unchanged turn is not drawn again. A snapshot taken with nothing new is the
 * same object.
 */
export class TranscriptReducer {
  private readonly turns: Turn[] = [];
  private readonly asks = new Map<string, PendingAsk>();
  /** A replayed request cannot reopen an answer in the same turn, while a newer turn, restart, or distinct request at a higher seq can reuse the id. */
  private readonly decidedAsks = new Map<string, { seq: number; epoch: number; fingerprint?: string }>();
  private readonly askFingerprints = new Map<string, string>();
  private askEpoch = 0;
  private readonly calls = new Map<string, ToolCall>();
  /** The seqs of the reader's messages read so far, each drawn once. */
  private readonly messageSeqs = new Set<number>();
  /** The calls in `calls` that have no result yet: what a new prompt or a turn's end abandons. */
  private readonly unresolved = new Set<ToolCall>();
  /** Where a call lives in `turns` (subagent calls have `turn: undefined`) and its registration key. */
  private readonly callLocations = new Map<ToolCall, CallLocation>();
  private readonly subagents = new Map<string, { turn: Turn; item: SubagentRow; index: number }[]>();
  private readonly compactions = new Map<string, CompactionLifecycle>();
  private readonly compactionRows = new Map<string, CompactionRow>();
  private readonly compactionMeta = new Map<CompactionRow, { turn: Turn; index: number; key?: string }>();
  private readonly resolutions = new WeakMap<CompactionLifecycle, CompactionLifecycle>();
  private readonly groupCache = new WeakMap<Turn, TurnGroupCache>();
  private tasks: BackgroundTask[] = [];
  private readonly cancelledTaskIds = new Set<string>();
  private readonly taskReplay = new BackgroundTaskReplay();
  private goal: Goal | undefined;
  private contextUsed: number | undefined;
  private contextMax: number | undefined;
  private model: string | undefined;
  private settings: { effort?: string; permissionMode?: string } = {};
  private compacting = false;
  private retry: Transcript["retry"];
  private modelRequestOpen = false;
  private authFailed = false;
  private rateLimit: Transcript["rateLimit"];
  private terminalPrompt: ScreenPrompt | undefined;
  private usageWindows: Transcript["usageWindows"];
  private codexUsage: Transcript["codexUsage"];
  private workingSince: number | undefined;
  /** The time of the last event this turn was given, for how long a thought took. */
  private lastTs: number | undefined;
  private current: Turn | null = null;
  private afterCompaction = false;

  /** Bumped by every event that changed anything; a turn's own count says when it last changed. */
  private version = 0;
  private readonly versions = new Map<Turn, number>();
  private readonly shown = new Map<Turn, Shown>();
  private asksVersion = 0;
  private lateQuestion: PendingAsk | undefined;
  private pendingAsks: { version: number; asks: PendingAsk[] } | null = null;
  private last: { version: number; live: boolean; transcript: Transcript } | null = null;

  constructor(private readonly options: { conversationId?: string | null; compactionContinuityKnown?: boolean } = {}) {}

  /** A turn something has just changed: it is built again for the next snapshot. */
  private touch(turn: Turn) {
    this.versions.set(turn, this.version);
  }

  private markWorkDirty(turn: Turn, index: number) {
    const cache = this.groupCache.get(turn);
    if (cache && index < cache.dirtyFrom) {
      cache.dirtyFrom = index;
    }
  }

  private pushWork(turn: Turn, item: WorkItem): number {
    const index = turn.work.length;
    turn.work.push(item);
    this.markWorkDirty(turn, index);
    return index;
  }

  private findWorkIndex(turn: Turn, hint: number, match: (item: WorkItem) => boolean): number {
    if (hint >= 0 && hint < turn.work.length && match(turn.work[hint])) return hint;
    return turn.work.findIndex(match);
  }

  /**
   * Copy-on-write replacement of a tracked `ToolCall`. Previously handed-out
   * snapshots keep their immutable `ToolCall` and `WorkItem` objects untouched,
   * while `turn.work` and lookup indices point to `next` in O(1) for the common
   * unshifted case.
   */
  private replaceCall(existing: ToolCall, next: ToolCall, keepUnresolved: boolean): void {
    const meta = this.callLocations.get(existing);
    this.callLocations.delete(existing);
    this.unresolved.delete(existing);
    if (keepUnresolved) this.unresolved.add(next);

    const rawCallId = meta?.rawCallId ?? existing.callId;
    if (this.calls.get(rawCallId) === existing) this.calls.set(rawCallId, next);
    if (existing.callId !== rawCallId && this.calls.get(existing.callId) === existing) {
      this.calls.set(existing.callId, next);
    }
    if (next.callId !== rawCallId && next.callId !== existing.callId) {
      this.calls.set(next.callId, next);
    }

    const turn = meta?.turn;
    if (turn) {
      const idx = this.findWorkIndex(turn, meta.index, (item) => item.kind === "tool" && item.call === existing);
      if (idx >= 0) {
        turn.work[idx] = { kind: "tool", call: next, key: turn.work[idx].key };
        this.callLocations.set(next, { turn, index: idx, rawCallId });
        this.markWorkDirty(turn, idx);
      } else {
        this.callLocations.set(next, { turn, index: -1, rawCallId });
      }
      this.touch(turn);
    } else {
      this.callLocations.set(next, { turn: undefined, index: -1, rawCallId });
    }
  }

  private replaceCompactionRow(existing: CompactionRow, next: CompactionRow): void {
    const meta = this.compactionMeta.get(existing);
    if (!meta) return;
    this.compactionMeta.delete(existing);
    const { turn, key } = meta;
    const idx = this.findWorkIndex(turn, meta.index, (item) => item === existing);
    if (idx >= 0) {
      turn.work[idx] = next;
      this.markWorkDirty(turn, idx);
    }
    if (key !== undefined && this.compactionRows.get(key) === existing) {
      this.compactionRows.set(key, next);
    }
    this.compactionMeta.set(next, { turn, index: idx, key });
    this.touch(turn);
  }

  /**
   * What became of the reader's message under `seq` on its way to the agent
   * (#722), wherever it is drawn now. A snapshot already handed out holds the
   * message itself, so it is replaced rather than changed, and its turn is
   * built again.
   */
  private changeMessage(seq: number, change: (message: Delivery & { text: string }) => Delivery & { text?: string }) {
    const found = findMessage(this.turns, seq);
    if (!found) return;
    const { turn, at } = found;
    if (at === undefined) {
      const prompt = turn.prompt!;
      turn.prompt = { ...prompt, ...change(prompt) };
    } else {
      const item = turn.work[at] as Extract<WorkItem, { kind: "queued" | "message" }>;
      turn.work[at] = { ...item, ...change(item) };
      this.markWorkDirty(turn, at);
    }
    this.touch(turn);
  }

  private ensureTurn(event: AgentEvent): Turn {
    if (!this.current) {
      this.current = { key: `t${event.seq}`, seq: event.seq, ts: event.ts, agent: event.harness, model: this.model, work: [], toolCount: 0, editedFiles: 0, live: false };
      this.turns.push(this.current);
    }
    this.touch(this.current);
    return this.current;
  }

  /** Every call still waiting for its result is given up on. */
  private abandonUnresolved() {
    if (!this.unresolved.size) return;
    for (const call of [...this.unresolved]) {
      if (call.abandoned === true) continue;
      this.replaceCall(call, { ...call, abandoned: true }, true);
    }
  }

  // A compaction's summary is drawn under the compaction it follows.
  private attachSummary(event: AgentEvent, summary: string) {
    const turn = this.ensureTurn(event);
    let compactionIndex = -1;
    for (let i = turn.work.length - 1; i >= 0; i--) {
      if (turn.work[i].kind === "compaction") { compactionIndex = i; break; }
    }
    const compaction = compactionIndex >= 0 ? turn.work[compactionIndex] : undefined;
    if (compaction?.kind === "compaction" && compaction.summary === undefined) {
      const next: CompactionRow = { ...compaction, summary };
      if (this.compactionMeta.has(compaction)) {
        this.replaceCompactionRow(compaction, next);
      } else {
        turn.work[compactionIndex] = next;
        this.markWorkDirty(turn, compactionIndex);
      }
    } else {
      this.pushWork(turn, { kind: "compaction", summary, key: `k${event.seq}`, seq: event.seq });
    }
  }

  /**
   * A `!` command's record (#1294). Its input and its output are written
   * apart and drawn as one block, in the turn already open or a turn of its
   * own; neither is a prompt. Typed in the composer, the command went out as
   * `!command` and was drawn as one: its output turns that prompt, which the
   * agent has done nothing about, into the block.
   */
  private addShell(event: AgentEvent, record: ShellRecord) {
    const done = record.stdout !== undefined || record.stderr !== undefined || record.exitCode !== undefined;
    const filled = { stdout: record.stdout ?? "", stderr: record.stderr ?? "", ...(record.exitCode !== undefined ? { exitCode: record.exitCode } : {}), done };
    const current = this.current;
    if (record.command === undefined && current) {
      const lastIndex = current.work.length - 1;
      const last = lastIndex >= 0 ? current.work[lastIndex] : undefined;
      if (last?.kind === "shell" && !last.done) {
        current.work[lastIndex] = { ...last, ...filled };
        this.markWorkDirty(current, lastIndex);
        this.touch(current);
        return;
      }
      const typed = current.prompt?.text.trim();
      if (event.harness === "claude" && typed?.startsWith("!") && !current.completed && !current.work.some((item) => item.kind !== "queued")) {
        const prompt = current.prompt!;
        delete current.prompt;
        current.work.unshift({ kind: "shell", command: typed.slice(1).trim(), ...filled, ...(prompt.author ? { author: prompt.author } : {}), key: `sh${prompt.seq}`, seq: prompt.seq, ts: prompt.ts });
        this.markWorkDirty(current, 0);
        // The tab is not working on it: nothing was asked of the agent.
        this.workingSince = undefined;
        this.touch(current);
        return;
      }
    }
    this.pushWork(this.ensureTurn(event), { kind: "shell", ...(record.command !== undefined ? { command: record.command } : {}), ...filled, key: `sh${event.seq}`, seq: event.seq, ts: event.ts });
  }

  private newTurn(event: AgentEvent, prompt?: Turn["prompt"]): Turn {
    this.askEpoch++;
    const turn: Turn = { key: `t${event.seq}`, seq: event.seq, ts: event.ts, agent: event.harness, model: this.model, work: [], toolCount: 0, editedFiles: 0, live: false };
    if (prompt) turn.prompt = prompt;
    this.current = turn;
    this.turns.push(turn);
    this.touch(turn);
    return turn;
  }

  push(event: AgentEvent): void {
    this.version++;
    const payload: Payload = event.payload;
    if (payload.type === "context_window_changed") {
      if (!event.subagent) this.contextMax = payload.contextMax;
      return;
    }
    const followsCompaction = this.afterCompaction;
    const previousTs = this.lastTs;
    const eventAt = Date.parse(event.ts);
    if (!event.subagent && Number.isFinite(eventAt)) this.lastTs = eventAt;
    // The app may clear a standing recovery between the two as the summary is taken for a prompt.
    if (!event.subagent && payload.type !== "recovery" && payload.type !== "goal_updated" && payload.type !== "goal_cleared" && payload.type !== "terminal_prompt") this.afterCompaction = payload.type === "context_compacted";
    switch (payload.type) {
      case "goal_updated":
        if (!event.subagent && event.harness === "codex") this.goal = payload.goal;
        break;
      case "goal_cleared":
        if (!event.subagent && event.harness === "codex") this.goal = undefined;
        break;
      case "user_message": {
        // A cloud member's message names them by id alone (PRO-141): what the
        // transcript draws, copies and parses goes by a named author, as before.
        const author = payload.author?.displayName ? payload.author : undefined;
        if (followsCompaction && !payload.queued && !author && payload.text.startsWith(COMPACTION_SUMMARY_OPENING)) {
          this.attachSummary(event, payload.text);
          break;
        }
        // A second copy of a message already drawn (#1284) is not a second
        // message: a late copy of a queued one would otherwise wait as a
        // Queued card that nothing clears, after the agent has answered it.
        if (this.messageSeqs.has(event.seq)) break;
        this.messageSeqs.add(event.seq);
        this.lateQuestion = undefined;
        // Only Claude Code's own record of a `!` command, which names nobody:
        // a message someone sent is drawn as theirs, whatever it holds.
        const shell = event.harness === "claude" && !author ? shellRecord(visibleUserText(payload.text)) : null;
        if (shell) {
          this.addShell(event, shell);
          break;
        }
        // A message TerminalX put in a bot's chat (PRO-539) keeps the whole text its agent was given: the card shows
        // it as written, behind a toggle, and draws everything else from `bot`.
        const text = payload.bot ? payload.text : withoutAuthorBrief(withoutHarnessBlocks(visibleUserText(payload.text)));
        const bot = payload.bot ? { bot: payload.bot } : {};
        if (!text.trim() && !payload.images?.length && !payload.files?.length && text !== payload.text) break;
        // Queued behind the turn the agent is on, even one that has drawn
        // nothing yet: a turn the agent started itself is heard of before its
        // first record (#540), and the message is not that turn's prompt.
        if (payload.queued) {
          this.pushWork(this.ensureTurn(event), { kind: "queued", baseline: payload.baseline, author, ...bot, text, key: `q${event.seq}`, seq: event.seq, ts: event.ts, messageTs: event.messageTs, images: payload.images, ...(payload.files?.length ? { files: payload.files } : {}) });
          break;
        }
        this.abandonUnresolved();
        this.newTurn(event, { baseline: payload.baseline, author, ...bot, text, images: payload.images, ...(payload.files?.length ? { files: payload.files } : {}), ts: event.ts, messageTs: event.messageTs, seq: event.seq });
        this.modelRequestOpen = false;
        this.workingSince = Date.parse(event.ts);
        break;
      }
      case "turn_started": {
        // A turn the agent started itself (#540): nobody's prompt, and a line
        // saying what started it.
        if (payload.startedBy) {
          // Bare local commands often have no completion event. Their status
          // output is not the next scheduled turn's work (#566). A command
          // with model/tool work already underway still owns that work.
          const current = this.current;
          if (!this.modelRequestOpen && current?.prompt && current.prompt.text.startsWith("/") && !/[\r\n]/.test(current.prompt.text)
            && current.work.every((item) => item.kind === "status" || item.kind === "queued" || item.kind === "compaction")) {
            const waiting = current.work.filter((item) => item.kind === "queued");
            if (waiting.length) {
              current.work = current.work.filter((item) => item.kind !== "queued");
              this.markWorkDirty(current, 0);
            }
            this.touch(current);
            this.current = null;
            const target = this.ensureTurn(event);
            if (waiting.length) {
              const startAt = target.work.length;
              target.work.push(...waiting);
              this.markWorkDirty(target, startAt);
            }
          }
          this.pushWork(this.ensureTurn(event), { kind: "status", text: payload.startedBy, initiatingPrompt: payload.initiatingPrompt, key: `st${event.seq}`, seq: event.seq });
          this.modelRequestOpen = false;
          this.workingSince = Date.parse(event.ts);
        }
        if (payload.promptSeq == null) break;
        const taken = takeMessage(this.turns, payload.promptSeq);
        if (!taken) break;
        const { prompt, from, at: takenAt } = taken;
        if (takenAt !== undefined) this.markWorkDirty(from, takenAt);
        this.touch(from);
        // The open turn has no prompt yet, unless it is the one the message
        // came out of and the agent's earlier work stays there.
        const open = this.current;
        let current: Turn;
        if (open && !open.completed && !open.prompt && (open !== from || !open.work.length)) {
          open.prompt = prompt;
          this.touch(open);
          current = open;
        } else {
          this.abandonUnresolved();
          current = this.newTurn(event, prompt);
        }
        // What was queued after it waits behind this turn now (#551), where it
        // can still be sent now: the agent takes what it holds in order. One
        // queued before it and still a note was taken mid-turn in a log from
        // before `prompt_absorbed`, and stays in the turn that read it. A
        // turn stopped to send one now puts that one first, so all of what
        // it held waits.
        if (from !== current) {
          const stopped = from.completed?.status === "aborted";
          const waiting = (item: WorkItem) => item.kind === "queued" && (stopped || item.seq > prompt.seq);
          const moved = from.work.filter(waiting);
          if (moved.length) {
            current.work.unshift(...moved);
            this.markWorkDirty(current, 0);
            from.work = from.work.filter((item) => !waiting(item));
            this.markWorkDirty(from, 0);
          }
        }
        // A turn that only ever held the message goes with it.
        if (from !== current && !from.prompt && !from.work.length && !from.completed) {
          this.turns.splice(this.turns.indexOf(from), 1);
          this.versions.delete(from);
          this.shown.delete(from);
          this.groupCache.delete(from);
        }
        this.modelRequestOpen = false;
        this.workingSince = Date.parse(event.ts);
        break;
      }
      case "prompt_absorbed": {
        const found = pullQueued(this.turns, payload.promptSeq);
        if (!found) break;
        const { item, turn, at } = found;
        this.markWorkDirty(turn, at);
        this.touch(turn);
        const message: WorkItem = { ...item, kind: "message", key: `m${item.seq}` };
        // Placed where the agent read it: what it did before then was not
        // its answer to it.
        const current = this.current;
        if (current && !current.completed) {
          this.pushWork(current, message);
          if (this.workingSince === undefined && Number.isFinite(eventAt)) this.workingSince = eventAt;
          this.touch(current);
        } else {
          turn.work.splice(at, 0, message);
          this.markWorkDirty(turn, at);
        }
        break;
      }
      case "input_occupied": {
        this.changeMessage(payload.promptSeq, () => ({ inputOccupied: payload.occupied || undefined, inputChoice: (payload.occupied && payload.choice) || undefined }));
        break;
      }
      case "prompt_replaced": {
        // Drawn where it was, never answered: what the agent took in its place has a message of its own.
        this.changeMessage(payload.promptSeq, () => ({ replaced: true }));
        break;
      }
      case "prompt_withdrawn": {
        this.changeMessage(payload.promptSeq, () => ({ withdrawn: true, unconfirmed: payload.unconfirmed, inputOccupied: undefined, inputChoice: undefined }));
        break;
      }
      case "prompt_joined": {
        // Received inside another message's prompt, which shows it: its own bubble goes, and what was sent stays with that one.
        const taken = takeMessage(this.turns, payload.promptSeq);
        if (!taken) break;
        const { prompt, from, at: takenAt } = taken;
        if (takenAt !== undefined) this.markWorkDirty(from, takenAt);
        this.touch(from);
        // A message held and delivered again as itself (PRO-310) adds nothing to what was sent.
        this.changeMessage(payload.intoSeq, (into) => (prompt.text === (into.sent ?? into.text) ? {} : { sent: [into.sent ?? into.text, prompt.text].join("\n\n") }));
        if (!from.prompt && !from.work.length && (!from.completed || from.completed.status === "aborted")) {
          this.turns.splice(this.turns.indexOf(from), 1);
          this.versions.delete(from);
          this.shown.delete(from);
          this.groupCache.delete(from);
          if (this.current === from) this.current = null;
        }
        break;
      }
      case "prompt_changed": {
        // One message, showing what the agent received; what was sent stays with it.
        this.changeMessage(payload.promptSeq, (message) => ({ sent: message.sent ?? message.text, text: withoutAuthorBrief(withoutHarnessBlocks(visibleUserText(payload.text))) }));
        break;
      }
      case "assistant_text": {
        const turn = this.ensureTurn(event);
        if (!event.subagent && this.workingSince === undefined && Number.isFinite(eventAt)) this.workingSince = eventAt;
        const text = withoutStatusBlock(payload.text);
        if (text.trim()) this.pushWork(turn, { kind: "text", text, key: `a${event.seq}`, seq: event.seq, messageTs: event.messageTs });
        this.modelRequestOpen = false;
        break;
      }
      case "reasoning": {
        const turn = this.ensureTurn(event);
        if (!event.subagent && this.workingSince === undefined && Number.isFinite(eventAt)) this.workingSince = eventAt;
        const durationMs = !event.subagent && previousTs != null && Number.isFinite(eventAt) && eventAt >= previousTs ? eventAt - previousTs : undefined;
        if (payload.text.trim()) this.pushWork(turn, { kind: "reasoning", text: payload.text, key: `r${event.seq}`, seq: event.seq, ...(durationMs != null ? { durationMs } : {}) });
        break;
      }
      case "tool_call_started": {
        const turn = this.ensureTurn(event);
        if (!event.subagent && this.workingSince === undefined && Number.isFinite(eventAt)) this.workingSince = eventAt;
        const rawCallId = payload.callId?.trim() ?? "";
        // One id names one call: repeated streaming/reconciled starts for the same callId
        // update the existing tool row in place instead of appending duplicate spinning rows.
        // Guard against empty or reused callIds from providers so distinct commands never
        // overwrite an earlier call's label/input in place or collide on React/disclosure keys.
        const existing = rawCallId ? this.calls.get(rawCallId) : undefined;
        const existingTurn = existing ? this.callLocations.get(existing)?.turn : undefined;
        const incomingHasInput = hasNonEmptyToolInput(payload.input);
        const canUpdateInPlace =
          !!existing &&
          (!existingTurn || existingTurn === turn) &&
          (!incomingHasInput || isSameToolCallTarget(existing, payload.input, payload.name));
        if (existing && canUpdateInPlace) {
          const mergedInput = mergeToolInput(existing.input, payload.input);
          const mergedToolType =
            payload.toolType && payload.toolType !== "other"
              ? payload.toolType
              : existing.toolType || payload.toolType;
          const mergedTitle = payload.title?.trim() ? payload.title : existing.title;
          const call: ToolCall = {
            ...existing,
            name: payload.name || existing.name,
            toolType: mergedToolType,
            input: mergedInput,
            title: mergedTitle,
            subagent: event.subagent ?? existing.subagent,
            startedTs: existing.startedTs ?? event.ts,
          };
          this.replaceCall(existing, call, !call.result);
          if (!existingTurn && !event.subagent) {
            const index = this.pushWork(turn, { kind: "tool", call, key: `c${call.callId}` });
            const loc = this.callLocations.get(call);
            this.callLocations.set(call, { turn, index, rawCallId: loc?.rawCallId ?? rawCallId });
            turn.toolCount++;
          }
          if (!event.subagent) this.modelRequestOpen = false;
          break;
        }
        const uniqueCallId = !rawCallId
          ? `anon-${event.seq}`
          : existing
            ? `${rawCallId}@${event.seq}`
            : rawCallId;
        const call: ToolCall = {
          callId: uniqueCallId,
          name: payload.name,
          toolType: payload.toolType,
          input: payload.input,
          title: payload.title,
          seq: event.seq,
          subagent: event.subagent,
          startedTs: event.ts,
        };
        this.calls.set(rawCallId, call);
        if (uniqueCallId !== rawCallId) this.calls.set(uniqueCallId, call);
        this.unresolved.add(call);
        if (!event.subagent) {
          const index = this.pushWork(turn, { kind: "tool", call, key: `c${uniqueCallId}` });
          this.callLocations.set(call, { turn, index, rawCallId });
          turn.toolCount++;
          this.modelRequestOpen = false;
        } else {
          this.callLocations.set(call, { turn: undefined, index: -1, rawCallId });
        }
        break;
      }
      case "tool_call_completed": {
        const lookupId = payload.callId?.trim() ?? "";
        const call = this.calls.get(lookupId) ?? this.calls.get(payload.callId);
        if (call) {
          const next: ToolCall = { ...call, result: payload.result, abandoned: false, endedTs: event.ts };
          this.replaceCall(call, next, !next.result);
          this.tasks = this.taskReplay.completed(this.tasks, next);
          const paths = payload.result.images?.map((image) => image.url).filter(Boolean) ?? [];
          if (paths.length && !next.subagent) this.pushWork(this.ensureTurn(event), { kind: "media", paths, key: `v${next.callId}`, seq: event.seq });
        }
        break;
      }
      case "file_edits": {
        const call = payload.callId ? this.calls.get(payload.callId) : undefined;
        if (call) {
          const next: ToolCall = { ...call, edits: (call.edits ?? []).concat(payload.edits) };
          this.replaceCall(call, next, this.unresolved.has(call));
        }
        if (this.current) {
          this.current.editedFiles += new Set(payload.edits.map((edit) => edit.path)).size;
          this.touch(this.current);
        }
        break;
      }
      case "turn_checkpoint": {
        if (!event.subagent) {
          let target: Turn | undefined;
          for (let i = this.turns.length - 1; i >= 0; i--) {
            const candidate = this.turns[i];
            if (candidate.seq === payload.seq || candidate.prompt?.seq === payload.seq) {
              target = candidate;
              break;
            }
          }
          // A message that waited is taken before its turn starts, and the checkpoint names that start: a place inside
          // the turn, not its first event. Without this it opened an empty turn of nobody's, and the real one had none.
          target ??= [...this.turns].reverse().find((candidate) => candidate.seq < payload.seq && (candidate.completed?.seq ?? 0) > payload.seq);
          const turn = target ?? this.ensureTurn(event);
          turn.checkpointSeq = payload.seq;
          if (turn.prompt && !turn.prompt.baseline && payload.base) {
            turn.prompt = { ...turn.prompt, baseline: payload.base };
          }
          if (turn.completed && !turn.completed.head && payload.head) {
            turn.completed = { ...turn.completed, head: payload.head };
          }
          this.touch(turn);
        }
        break;
      }
      case "turn_completed": {
        const turn = this.ensureTurn(event);
        this.abandonUnresolved();
        // Saved before the runtime told a stop from a failure: a stop signal ended the agent. Read it as it is
        // recorded now, a stopped turn, and take back the error it was given.
        const stopped = payload.status === "error" && STOP_SIGNAL_EXIT.test(payload.detail ?? "");
        const done = stopped ? { ...payload, status: "aborted" as const, finalText: undefined, detail: undefined } : payload;
        // The exit wrote its error just before the turn's end; earlier errors in the turn are its own.
        if (stopped && turn.work.at(-1)?.kind === "error") {
          turn.work = turn.work.slice(0, -1);
          this.markWorkDirty(turn, turn.work.length);
        }
        turn.completed = { seq: event.seq, status: done.status, durationMs: done.durationMs, ts: event.ts, head: done.head };
        const finalText = done.finalText ? withoutStatusBlock(done.finalText) : undefined;
        const lastText = [...turn.work].reverse().find((item) => item.kind === "text");
        if (finalText && finalText.trim() && (!lastText || (lastText.kind === "text" && lastText.text.trim() !== finalText.trim()))) {
          // A stopped turn's last words are its answer so far, shown like any reply; only an error keeps them apart.
          if (done.status !== "ok" && done.status !== "aborted") turn.finalText = finalText;
          else if (done.status === "aborted" || !lastText) this.pushWork(turn, { kind: "text", text: finalText, key: `f${event.seq}`, seq: event.seq, messageTs: event.messageTs });
        }
        if (done.status !== "ok" && done.detail) turn.detail = done.detail;
        if (done.usage) {
          if (done.usage.contextUsed != null) this.contextUsed = done.usage.contextUsed;
          this.contextMax = contextMaxForUsage(event.harness, done.usage, this.contextMax);
          if (done.usage.model) this.model = done.usage.model;
          turn.usage = done.usage;
          turn.model = done.usage.model ?? turn.model;
        }
        if (this.settings.effort || this.settings.permissionMode) turn.settings = { ...this.settings };
        if (done.authFailed) this.authFailed = true;
        this.modelRequestOpen = false;
        this.compacting = false;
        this.retry = undefined;
        this.workingSince = undefined;
        this.current = null;
        this.askEpoch++;
        break;
      }
      case "permission_requested": {
        const fingerprint = JSON.stringify(["p", payload.toolUseId, payload.toolName, payload.input, payload.title ?? null, payload.description ?? null]);
        const decided = this.decidedAsks.get(payload.requestId);
        if (this.asks.has(payload.requestId)) break;
        if (decided !== undefined) {
          if (event.seq <= decided.seq) break;
          if (decided.epoch === this.askEpoch && (decided.fingerprint === undefined || decided.fingerprint === fingerprint)) break;
          this.decidedAsks.delete(payload.requestId);
        }
        this.askFingerprints.set(payload.requestId, fingerprint);
        this.asks.set(payload.requestId, {
          requestId: payload.requestId,
          toolUseId: payload.toolUseId,
          seq: event.seq,
          kind: "permission",
          ...nativeApproval({ toolName: payload.toolName, title: payload.title, description: payload.description, input: payload.input }),
          reason: payload.reason,
          agentId: payload.agentId,
          agentType: payload.agentType,
          cwd: payload.cwd,
          options: payload.options,
        });
        this.asksVersion++;
        break;
      }
      case "questions_asked": {
        const fingerprint = JSON.stringify(["q", payload.toolUseId, payload.questions]);
        const decided = this.decidedAsks.get(payload.requestId);
        if (this.asks.has(payload.requestId)) break;
        if (decided !== undefined) {
          if (event.seq <= decided.seq) break;
          if (decided.epoch === this.askEpoch && (decided.fingerprint === undefined || decided.fingerprint === fingerprint)) break;
          this.decidedAsks.delete(payload.requestId);
        }
        this.askFingerprints.set(payload.requestId, fingerprint);
        this.asks.set(payload.requestId, { requestId: payload.requestId, toolUseId: payload.toolUseId, seq: event.seq, kind: "questions", questions: payload.questions });
        this.lateQuestion = undefined;
        this.asksVersion++;
        break;
      }
      case "permission_decided": {
        const decided = this.decidedAsks.get(payload.requestId);
        if (decided !== undefined && (event.seq <= decided.seq || (!this.asks.has(payload.requestId) && decided.epoch === this.askEpoch))) break;
        this.decidedAsks.set(payload.requestId, { seq: event.seq, epoch: this.askEpoch, fingerprint: this.askFingerprints.get(payload.requestId) });
        const prev = this.asks.get(payload.requestId);
        if (this.asks.delete(payload.requestId)) this.asksVersion++;
        const lapsed = /^lapsed$/i.test(payload.label.trim()) || /^expired\b/i.test(payload.label.trim());
        // A secret goes into the field that asked for it, never into a message.
        if (lapsed && prev?.kind === "questions" && prev.questions?.length && !prev.questions.some((question) => question.secret)) this.lateQuestion = prev;
        if (this.current && (!payload.automatic || lapsed)) {
          const prevInput = prev?.input && typeof prev.input === "object" ? (prev.input as Record<string, unknown>) : null;
          const detail = prev?.kind === "permission"
            ? (typeof prevInput?.command === "string" ? prevInput.command.split("\n")[0]
              : typeof prevInput?.file_path === "string" ? prevInput.file_path
              : typeof prevInput?.path === "string" ? prevInput.path
              : typeof prevInput?.url === "string" ? prevInput.url
              : typeof prevInput?.query === "string" ? prevInput.query
              : prev.title)
            : undefined;
          this.pushWork(this.current, {
            kind: "decision",
            label: payload.label,
            allowed: payload.allowed,
            automatic: payload.automatic,
            ...(prev?.toolName ? { toolName: prev.toolName } : {}),
            ...(detail ? { detail } : {}),
            ts: event.ts,
            ...(lapsed ? { lapsed: true } : {}),
            key: `d${event.seq}`,
            seq: event.seq,
          });
          this.touch(this.current);
        }
        break;
      }
      case "permission_denied":
        break;
      case "subagent_started": {
        const turn = this.ensureTurn(event);
        const known = this.subagents.get(payload.agentId) ?? [];
        const existingInTurn = known.find((entry) => entry.turn === turn);
        if (existingInTurn) {
          if (payload.label && existingInTurn.item.label !== payload.label) {
            const next: SubagentRow = { ...existingInTurn.item, label: payload.label };
            const idx = this.findWorkIndex(turn, existingInTurn.index, (w) => w === existingInTurn.item);
            if (idx >= 0) {
              turn.work[idx] = next;
              existingInTurn.index = idx;
              this.markWorkDirty(turn, idx);
            }
            existingInTurn.item = next;
          }
          this.touch(turn);
          break;
        }
        const item: SubagentRow = { kind: "subagent", agentId: payload.agentId, label: payload.label, done: false, key: `s${payload.agentId}`, seq: event.seq };
        const index = this.pushWork(turn, item);
        known.push({ turn, item, index });
        this.subagents.set(payload.agentId, known);
        break;
      }
      case "subagent_completed": {
        // The first row for it in each turn that has one.
        const marked = new Set<Turn>();
        for (const entry of this.subagents.get(payload.agentId) ?? []) {
          if (marked.has(entry.turn)) continue;
          marked.add(entry.turn);
          if (!entry.item.done) {
            const next: SubagentRow = { ...entry.item, done: true };
            const idx = this.findWorkIndex(entry.turn, entry.index, (w) => w === entry.item);
            if (idx >= 0) {
              entry.turn.work[idx] = next;
              entry.index = idx;
              this.markWorkDirty(entry.turn, idx);
            }
            entry.item = next;
          }
          this.touch(entry.turn);
        }
        break;
      }
      case "background_tasks_changed": {
        const replayed = this.taskReplay.snapshot(payload.tasks, event.seq);
        this.tasks = this.cancelledTaskIds.size
          ? replayed.filter((t) => !this.cancelledTaskIds.has(t.id) && !this.cancelledTaskIds.has(`cmd:${t.id}`))
          : replayed;
        break;
      }
      case "background_task_cancelled": {
        const lookupId = payload.taskId.startsWith("cmd:") ? payload.taskId.slice(4) : payload.taskId;
        this.cancelledTaskIds.add(payload.taskId);
        this.cancelledTaskIds.add(lookupId);
        this.tasks = this.tasks.filter((t) => t.id !== payload.taskId && t.id !== lookupId);
        const item: WorkItem = {
          kind: "background_task_cancelled",
          taskId: payload.taskId,
          label: payload.label,
          ...(payload.kind ? { taskKind: payload.kind } : {}),
          ...(payload.command ? { command: payload.command } : {}),
          ...(payload.cwd ? { cwd: payload.cwd } : {}),
          ...(payload.output ? { output: payload.output } : {}),
          ...(payload.outputFile ? { outputFile: payload.outputFile } : {}),
          key: `bgc${event.seq}`,
          seq: event.seq,
          ts: event.ts,
        };
        if (this.current) {
          this.pushWork(this.current, item);
          this.touch(this.current);
        } else {
          // Record as a standalone chronological timeline entry without opening an incomplete turn
          // that a future prompt might merge into.
          const standalone: Turn = {
            key: `t${event.seq}`,
            seq: event.seq,
            ts: event.ts,
            agent: event.harness,
            model: this.model,
            work: [item],
            toolCount: 0,
            editedFiles: 0,
            live: false,
          };
          this.turns.push(standalone);
          this.touch(standalone);
        }
        break;
      }
      case "model_request_started":
        // A provider continuation can precede its prompt echo. Keep the
        // stopped turn historical while this new request is visibly active.
        this.ensureTurn(event);
        if (!event.subagent && this.workingSince === undefined && Number.isFinite(eventAt)) this.workingSince = eventAt;
        this.modelRequestOpen = true;
        break;
      case "usage_update":
        if (payload.contextUsed != null) this.contextUsed = payload.contextUsed;
        this.contextMax = contextMaxForUsage(event.harness, payload, this.contextMax);
        if (payload.model) this.model = payload.model;
        break;
      case "context_compaction_started":
        // Old unscoped starts cannot establish owner/connection continuity.
        this.pushWork(this.ensureTurn(event), { kind: "compaction", key: `k${event.seq}`, seq: event.seq,
          lifecycle: { turnId: "", itemId: event.id, state: "unknown", generation: null, retrying: false } });
        break;
      case "context_compaction_lifecycle": {
        const evidence = payload.evidence;
        const scope = evidence.scope;
        if (event.subagent || scope.subagentId !== null || scope.sessionId !== event.sessionId || scope.tabId !== event.tabId
          || scope.provider !== event.harness || scope.conversationId !== (this.options.conversationId ?? null)) break;
        if (evidence.type === "item_started" && (!payload.confirmedStart || !payload.persisted)) break;
        const scopeKey = JSON.stringify([scope.sessionId, scope.tabId, scope.conversationId, scope.provider, scope.threadId, scope.subagentId]);
        const previous = this.compactions.get(scopeKey) ?? emptyCompactionLifecycle(scope);
        // Append uncertainty is a loss of evidence, never an optimistic terminal.
        const admitted = !payload.persisted && previous.generation !== null
          ? { type: "continuity_lost" as const, scope, generation: previous.generation, reason: "disconnected" as const } : evidence;
        if (!payload.persisted && previous.generation === null) break;
        const next = reduceCompactionLifecycle(previous, admitted);
        this.compactions.set(scopeKey, next);
        if (payload.persisted && (evidence.type === "item_completed" || evidence.type === "completion_reconciled")) this.afterCompaction = true;
        for (const operation of Object.values(next.operations)) {
          const key = `${scopeKey}:${compactionOperationKey(operation)}`;
          const uncertain = !payload.persisted && operation.state === "unknown";
          const row = this.compactionRows.get(key);
          if (!row) {
            const created: CompactionRow = { kind: "compaction", key: `k${event.seq}:${key}`, seq: event.seq, lifecycle: operation, ...(uncertain ? { uncertain: true } : {}) };
            const turn = this.ensureTurn(event);
            const index = this.pushWork(turn, created);
            this.compactionRows.set(key, created);
            this.compactionMeta.set(created, { turn, index, key });
          } else {
            const nextUncertain = uncertain ? true : row.uncertain;
            if (row.lifecycle !== operation || row.uncertain !== nextUncertain) {
              const updated: CompactionRow = { ...row, lifecycle: operation, ...(nextUncertain !== undefined ? { uncertain: nextUncertain } : {}) };
              this.replaceCompactionRow(row, updated);
            } else {
              const meta = this.compactionMeta.get(row);
              if (meta) this.touch(meta.turn);
            }
          }
        }
        break;
      }
      case "context_compacted": {
        this.compacting = false;
        if (payload.postTokens != null) this.contextUsed = payload.postTokens;
        const turn = this.ensureTurn(event);
        this.pushWork(turn, { kind: "compaction", preTokens: payload.preTokens, postTokens: payload.postTokens, key: `k${event.seq}`, seq: event.seq });
        break;
      }
      case "compaction_summary":
        this.attachSummary(event, payload.text);
        break;
      case "api_retry":
        this.retry = { attempt: payload.attempt, maxRetries: payload.maxRetries, reason: payload.reason };
        break;
      case "rate_limited":
        this.rateLimit = { status: payload.status, resetsAt: payload.resetsAt, window: payload.window };
        // A warning changes nothing in the conversation; a refused request ended the turn.
        if (payload.status === "rejected" && payload.message) {
          const turn = this.ensureTurn(event);
          this.pushWork(turn, { kind: "error", text: payload.message, key: `e${event.seq}`, seq: event.seq });
        }
        break;
      case "status":
        // Older apps persisted a readiness guess as a permanent transcript
        // warning. It never established whether the prompt was delivered;
        // the recovery state now owns that question, including on reload.
        if (payload.text === "The agent was slow to start; check that your message arrived.") break;
        if (payload.text.startsWith("rate_limit:")) {
          try {
            const parsed = JSON.parse(payload.text.slice("rate_limit:".length));
            if (parsed && typeof parsed === "object") this.usageWindows = parsed;
          } catch {
            // Ignore malformed optional usage metadata.
          }
        } else if (payload.text.startsWith("codex_rate_limit:")) {
          try {
            const parsed = JSON.parse(payload.text.slice("codex_rate_limit:".length));
            const primary = parsed?.primary;
            if (primary && typeof primary.usedPercent === "number") {
              this.codexUsage = { usedPercent: primary.usedPercent, resetsAt: primary.resetsAt, windowMins: primary.windowDurationMins, plan: parsed.planType };
            }
          } catch {
            // Ignore malformed optional usage metadata.
          }
        } else if (!payload.text.startsWith("tool_pending:")) {
          // A cloud runtime that restarted several times says so each time,
          // and older apps wrote a session's closing again for every stop
          // asked for since: back to back, either is shown once. Every other
          // notice is shown as often as it was said.
          const turn = this.ensureTurn(event);
          const last = turn.work[turn.work.length - 1];
          const saidOnce = payload.text.startsWith(RUNTIME_RESTARTED_NOTICE) || payload.text.startsWith(SESSION_CLOSED_NOTICE);
          if (saidOnce) this.askEpoch++;
          if (saidOnce && last?.kind === "status" && last.text === payload.text) break;
          this.pushWork(turn, { kind: "status", text: payload.text, ...(payload.handoff ? { handoff: payload.handoff, ts: event.ts } : {}), key: `st${event.seq}`, seq: event.seq });
        }
        break;
      case "error": {
        const turn = this.ensureTurn(event);
        this.pushWork(turn, { kind: "error", text: payload.message, detail: payload.detail, key: `e${event.seq}`, seq: event.seq });
        break;
      }
      case "settings_changed":
        if (payload.effort) this.settings = { ...this.settings, effort: payload.effort };
        if (payload.permissionMode) this.settings = { ...this.settings, permissionMode: payload.permissionMode };
        break;
      case "terminal_prompt":
        if (!event.subagent) this.terminalPrompt = payload.prompt ?? undefined;
        break;
      case "conversation":
        // What the terminal asked belonged to the conversation before.
        this.terminalPrompt = undefined;
        break;
      case "delta":
      case "unknown":
        break;
    }
  }

  /** A compaction's lifecycle as the reader may take it: a reader gap is uncertainty (see `snapshot`). */
  private resolved(state: CompactionLifecycle): CompactionLifecycle {
    if (this.options.compactionContinuityKnown === true || state.generation === null) return state;
    let resolved = this.resolutions.get(state);
    if (!resolved) {
      resolved = reduceCompactionLifecycle(state, { type: "continuity_lost", scope: state.scope, generation: state.generation, reason: "disconnected" });
      this.resolutions.set(state, resolved);
    }
    return resolved;
  }

  /**
   * Synchronize a turn's cached grouped work from the earliest dirty index,
   * preserving object identity for every settled `WorkItem` and `tool_group`
   * before the dirty tail.
   */
  private syncGrouped(turn: Turn): WorkItem[] {
    const raw = turn.work;
    let cache = this.groupCache.get(turn);
    if (!cache) {
      cache = { grouped: [], rawStart: [], syncedLen: 0, dirtyFrom: 0 };
      this.groupCache.set(turn, cache);
    }
    const rawDirtyFrom = cache.dirtyFrom;
    if (rawDirtyFrom === Infinity && cache.syncedLen === raw.length) {
      return cache.grouped;
    }
    const dirtyFrom = Math.min(rawDirtyFrom, raw.length);

    const { grouped, rawStart } = cache;
    let g = grouped.length;
    if (dirtyFrom < cache.syncedLen) {
      if (g > 0 && rawStart[g - 1] <= dirtyFrom) {
        g = g - 1;
      } else if (g > 1 && rawStart[g - 2] <= dirtyFrom) {
        g = g - 2;
      } else {
        let lo = 0;
        let hi = g - 1;
        let found = 0;
        while (lo <= hi) {
          const mid = (lo + hi) >>> 1;
          if (rawStart[mid] <= dirtyFrom) {
            found = mid;
            lo = mid + 1;
          } else {
            hi = mid - 1;
          }
        }
        g = found;
      }
    }

    let resumeRaw = g < grouped.length ? rawStart[g] : cache.syncedLen;
    if (g > 0 && resumeRaw < raw.length) {
      const incoming = raw[resumeRaw];
      if (incoming.kind === "tool" && GROUPABLE.has(incoming.call.name) && standsInGroup(incoming.call)) {
        const name = incoming.call.name;
        const prev = grouped[g - 1];
        if (prev.kind === "tool_group" && prev.name === name) {
          g -= 1;
          resumeRaw = rawStart[g];
        } else if (prev.kind === "tool" && prev.call.name === name && standsInGroup(prev.call)) {
          while (g > 0) {
            const candidate = grouped[g - 1];
            if (candidate.kind === "tool" && candidate.call.name === name && standsInGroup(candidate.call)) {
              g -= 1;
            } else {
              break;
            }
          }
          resumeRaw = rawStart[g];
        }
      }
    }

    grouped.length = g;
    rawStart.length = g;

    let index = resumeRaw;
    while (index < raw.length) {
      const item = raw[index];
      if (item.kind === "tool" && GROUPABLE.has(item.call.name) && standsInGroup(item.call)) {
        let nextIndex = index + 1;
        const run: ToolCall[] = [item.call];
        while (nextIndex < raw.length) {
          const next = raw[nextIndex];
          if (next.kind === "tool" && next.call.name === item.call.name && standsInGroup(next.call)) {
            run.push(next.call);
            nextIndex++;
          } else break;
        }
        if (run.length >= GROUP_AT) {
          grouped.push({ kind: "tool_group", name: item.call.name, calls: run, key: `g${item.call.callId}` });
          rawStart.push(index);
          index = nextIndex;
          continue;
        }
      }
      grouped.push(item);
      rawStart.push(index);
      index++;
    }

    cache.syncedLen = raw.length;
    cache.dirtyFrom = Infinity;
    return grouped;
  }

  /**
   * The turn as handed out: its rows grouped, reusing immutable `WorkItem` and
   * `ToolCall` references across snapshots and only cloning rows that need an
   * abandoned or continuity-override overlay.
   */
  private present(turn: Turn, live: boolean, abandoned: boolean, overrides: Map<CompactionRow, CompactionOperation> | undefined): Turn {
    const grouped = this.syncGrouped(turn);
    if (!abandoned && !overrides) {
      return { ...turn, work: grouped.slice(), live };
    }
    const work = grouped.map((item): WorkItem => {
      switch (item.kind) {
        case "tool": {
          if (abandoned && this.unresolved.has(item.call) && item.call.abandoned !== true) {
            return { kind: "tool", call: { ...item.call, abandoned: true }, key: item.key };
          }
          return item;
        }
        case "tool_group": {
          if (abandoned && item.calls.some((call) => this.unresolved.has(call) && call.abandoned !== true)) {
            return {
              kind: "tool_group",
              name: item.name,
              calls: item.calls.map((call) => (this.unresolved.has(call) && call.abandoned !== true ? { ...call, abandoned: true } : call)),
              key: item.key,
            };
          }
          return item;
        }
        case "compaction": {
          const lifecycle = overrides?.get(item);
          return lifecycle ? { ...item, lifecycle } : item;
        }
        // Immutable items (and copy-on-write items never mutated in place after insertion).
        // Exhaustive switch guarantees tsc fails if a new WorkItem kind is added
        // without explicitly deciding whether present() must overlay it.
        case "subagent":
        case "shell":
        case "text":
        case "reasoning":
        case "queued":
        case "message":
        case "status":
        case "error":
        case "retry":
        case "decision":
        case "media":
        case "background_task_cancelled":
          return item;
        default: {
          const _exhaustive: never = item;
          return _exhaustive;
        }
      }
    });
    return { ...turn, work, live };
  }

  /** The transcript as it stands, with `live` saying whether the tab is running a turn now. */
  snapshot(live: boolean): Transcript {
    if (this.last && this.last.version === this.version && this.last.live === live) return this.last.transcript;
    // A reader gap is uncertainty, not evidence that the backend stopped. A
    // subsequent reconciled history read can establish current ownership again.
    let compacting = this.compacting;
    const overrides = new Map<Turn, Map<CompactionRow, CompactionOperation>>();
    for (const [scopeKey, state] of this.compactions) {
      for (const operation of Object.values(this.resolved(state).operations)) {
        const row = this.compactionRows.get(`${scopeKey}:${compactionOperationKey(operation)}`);
        const turn = row && this.compactionMeta.get(row)?.turn;
        if (row && turn && row.lifecycle !== operation) {
          const rows = overrides.get(turn) ?? new Map<CompactionRow, CompactionOperation>();
          rows.set(row, operation);
          overrides.set(turn, rows);
        }
        if (operation.state === "item_started") compacting = true;
      }
    }
    // With nothing running, a call still waiting for its result never gets one.
    const abandoning = new Set<Turn>();
    if (!live) for (const call of this.unresolved) {
      if (call.abandoned === true) continue;
      const turn = this.callLocations.get(call)?.turn;
      if (turn) abandoning.add(turn);
    }
    const lastTurn = this.turns[this.turns.length - 1];
    const turns = this.turns.map((turn) => {
      const isLive = live && turn === lastTurn && !turn.completed;
      const abandoned = abandoning.has(turn);
      const rows = overrides.get(turn);
      const version = this.versions.get(turn) ?? 0;
      const shown = this.shown.get(turn);
      if (shown && shown.version === version && shown.live === isLive && shown.abandoned === abandoned && sameOverrides(shown.overrides, rows)) return shown.turn;
      const presented = this.present(turn, isLive, abandoned, rows);
      this.shown.set(turn, { version, live: isLive, abandoned, overrides: rows, turn: presented });
      return presented;
    });
    if (!this.pendingAsks || this.pendingAsks.version !== this.asksVersion) {
      this.pendingAsks = { version: this.asksVersion, asks: [...this.asks.values()].sort((a, b) => a.seq - b.seq) };
    }
    const transcript: Transcript = {
      goal: this.goal,
      turns,
      pendingAsks: this.pendingAsks.asks,
      ...(this.lateQuestion ? { lateQuestion: this.lateQuestion } : {}),
      tasks: this.tasks,
      contextUsed: this.contextUsed,
      contextMax: this.contextMax,
      model: this.model,
      compacting,
      retry: this.retry,
      modelRequestOpen: live && this.modelRequestOpen,
      workingSince: live ? this.workingSince : undefined,
      authFailed: this.authFailed,
      rateLimit: this.rateLimit,
      terminalPrompt: this.terminalPrompt,
      usageWindows: this.usageWindows,
      codexUsage: this.codexUsage,
      changedSettings: this.settings.effort || this.settings.permissionMode ? { effort: !!this.settings.effort, permissionMode: !!this.settings.permissionMode } : undefined,
    };
    this.last = { version: this.version, live, transcript };
    return transcript;
  }
}

export function buildTranscript(events: AgentEvent[], live: boolean, options: { conversationId?: string | null; compactionContinuityKnown?: boolean } = {}): Transcript {
  const reducer = new TranscriptReducer(options);
  for (const event of events) reducer.push(event);
  return reducer.snapshot(live);
}

interface UsageReplacementRecord {
  version: number;
  updates: Array<{ version: number; index: number; prior: AgentEvent; next: AgentEvent }>;
}

const usageReplacements = new WeakMap<AgentEvent[], UsageReplacementRecord>();
const MAX_TRACKED_USAGE_UPDATES = 64;

/**
 * Coalesce a `usage_update` event in place at `index` inside `events` so
 * `ConversationView.update` can apply the update in O(1) without shifting
 * array indices or triggering an O(N) full transcript rebuild.
 */
export function replaceUsageEventInPlace(events: AgentEvent[], index: number, next: AgentEvent): void {
  const prior = events[index];
  events[index] = next;
  let record = usageReplacements.get(events);
  if (!record) {
    record = { version: 0, updates: [] };
    usageReplacements.set(events, record);
  }
  record.version += 1;
  record.updates.push({ version: record.version, index, prior, next });
  if (record.updates.length > MAX_TRACKED_USAGE_UPDATES) {
    record.updates.splice(0, record.updates.length - MAX_TRACKED_USAGE_UPDATES);
  }
}

/**
 * Whether `events` still holds the same prefix through `consumed` (`firstSeen`
 * at index 0 and `lastSeen` at `consumed - 1`), allowing tracked in-place
 * `usage_update` coalescing at those positions without forcing an O(N) rescan.
 */
export function isAppendOnlyContinuation(
  events: readonly AgentEvent[],
  consumed: number,
  firstSeen: AgentEvent | undefined,
  lastSeen: AgentEvent | undefined,
  usageReplacementVersion: number,
): { ok: boolean; usageReplacementVersion: number } {
  const meta = usageReplacements.get(events as AgentEvent[]);
  const latestVersion = meta?.version ?? 0;
  if (events.length < consumed) return { ok: false, usageReplacementVersion: latestVersion };
  if (consumed === 0) return { ok: true, usageReplacementVersion: latestVersion };
  if (events[0] === firstSeen && events[consumed - 1] === lastSeen) {
    return { ok: true, usageReplacementVersion: latestVersion };
  }
  if (meta && meta.version > usageReplacementVersion) {
    const oldestTracked = meta.updates[0]?.version ?? meta.version + 1;
    if (usageReplacementVersion + 1 >= oldestTracked) {
      let curFirst = firstSeen;
      let curLast = lastSeen;
      for (const u of meta.updates) {
        if (u.version <= usageReplacementVersion) continue;
        if (u.index === 0 && u.prior === curFirst) curFirst = u.next;
        if (u.index === consumed - 1 && u.prior === curLast) curLast = u.next;
      }
      if (curFirst === events[0] && curLast === events[consumed - 1]) {
        return { ok: true, usageReplacementVersion: meta.version };
      }
    }
  }
  return { ok: false, usageReplacementVersion: latestVersion };
}

const EMPTY_AGENT_EVENTS: AgentEvent[] = [];

/**
 * One conversation of a tab's log as the log grows (#727): its events and
 * its transcript, built on from what was there before. A log that was
 * replaced rather than appended to (a history read merged into it) is read
 * again from the start.
 */
export class ConversationView {
  private source: AgentEvent[] | null = null;
  private consumed = 0;
  private firstSeen: AgentEvent | undefined;
  private lastSeen: AgentEvent | undefined;
  private usageReplacementVersion = 0;
  private under: string | null = null;
  private own: AgentEvent[] = [];
  private ownView: AgentEvent[] = [];
  private ownViewDirty = false;
  private ownVersion = 0;
  private talked = new Set<string | null>();
  private talkedView: ReadonlySet<string | null> = new Set();
  private talkedViewDirty = false;
  private recoveryState: RecoveryKind | null = null;
  private heldState: HeldQueue = EMPTY_HELD_QUEUE;
  private changeBaseEvent: AgentEvent | null = null;
  private changeBaseSeq = -1;
  private changeEventsView: AgentEvent[] = EMPTY_AGENT_EVENTS;
  private lastNonRecoveryPromptSeq: number | undefined = undefined;
  private tailEventsView: readonly AgentEvent[] = EMPTY_AGENT_EVENTS;
  private reducer: TranscriptReducer;

  /**
   * `whole`: every event of the log is this conversation's, markers or not (a cloud tab's log, as `buildTranscript` reads it).
   * `initialConversation`: conversation active immediately before `events[0]` on a tail-loaded slice whose `Payload::Conversation` marker predates the loaded window.
   */
  constructor(
    readonly conversation: string | null,
    readonly compactionContinuityKnown: boolean,
    readonly whole = false,
    readonly initialConversation: string | null = null,
  ) {
    this.under = initialConversation;
    this.reducer = this.fresh();
  }

  private fresh() {
    return new TranscriptReducer(this.whole
      ? { compactionContinuityKnown: this.compactionContinuityKnown }
      : { conversationId: this.conversation, compactionContinuityKnown: this.compactionContinuityKnown });
  }

  private applyDerivedEvent(event: AgentEvent): void {
    this.recoveryState = stepRecovery(this.recoveryState, event);
    this.heldState = stepHeldQueue(this.heldState, event);
    const p = event.payload;
    if (p.type === "turn_checkpoint") {
      this.changeBaseEvent = event;
      this.changeBaseSeq = event.seq;
      this.changeEventsView = [event];
    } else if (p.type === "user_message" && !p.queued && p.baseline) {
      this.changeBaseEvent = event;
      this.changeBaseSeq = event.seq;
      this.changeEventsView = [event];
    } else if (p.type === "turn_completed" && p.head && event.seq > this.changeBaseSeq) {
      this.changeEventsView = this.changeBaseEvent ? [this.changeBaseEvent, event] : [event];
    }
    if (!event.subagent && p.type === "user_message" && !p.queued && p.text !== RECOVERY_PROMPT) {
      this.lastNonRecoveryPromptSeq = event.seq;
    }
  }

  /** Read what was appended to `events` since the last call. */
  update(events: AgentEvent[]): this {
    const meta = usageReplacements.get(events);
    let appended =
      events === this.source &&
      events.length >= this.consumed &&
      (this.consumed === 0 || (events[0] === this.firstSeen && events[this.consumed - 1] === this.lastSeen));
    let appliedUsageUpdate = false;

    // Fast path: if `events` was mutated ONLY by in-place `usage_update`
    // coalescing, apply those replacements incrementally in O(1) instead of
    // discarding `this.reducer` and replaying the entire history.
    if (events === this.source && events.length >= this.consumed && meta && meta.version > this.usageReplacementVersion) {
      const oldestTracked = meta.updates[0]?.version ?? meta.version + 1;
      if (this.usageReplacementVersion + 1 >= oldestTracked) {
        const pending = meta.updates.filter((u) => u.version > this.usageReplacementVersion);
        let headMatches = this.consumed === 0 || events[0] === this.firstSeen;
        let tailMatches = this.consumed === 0 || events[this.consumed - 1] === this.lastSeen;
        if ((!headMatches || !tailMatches) && this.consumed > 0) {
          let curHead: AgentEvent | undefined = this.firstSeen;
          let curTail: AgentEvent | undefined = this.lastSeen;
          for (const u of pending) {
            if (u.index === 0 && u.prior === curHead) curHead = u.next;
            if (u.index === this.consumed - 1 && u.prior === curTail) curTail = u.next;
          }
          headMatches = curHead === events[0];
          tailMatches = curTail === events[this.consumed - 1];
        }
        if (headMatches && tailMatches) {
          appended = true;
          for (const u of pending) {
            if (u.index < this.consumed) {
              if (this.whole && this.own[u.index] === u.prior) {
                this.own[u.index] = u.next;
                this.reducer.push(u.next);
                appliedUsageUpdate = true;
                continue;
              }
              for (let j = this.own.length - 1; j >= 0; j--) {
                if (this.own[j] === u.prior) {
                  this.own[j] = u.next;
                  this.reducer.push(u.next);
                  appliedUsageUpdate = true;
                  break;
                }
              }
            }
          }
          if (this.consumed > 0) {
            this.firstSeen = events[0];
            this.lastSeen = events[this.consumed - 1];
          }
          this.usageReplacementVersion = meta.version;
        }
      } else {
        // More usage replacements occurred than the rolling history window retains,
        // so fall back to a full replay to ensure no interior update is missed.
        appended = false;
      }
    }

    if (!appended) {
      this.source = events;
      this.consumed = 0;
      this.firstSeen = undefined;
      this.lastSeen = undefined;
      this.usageReplacementVersion = meta?.version ?? 0;
      this.under = this.initialConversation;
      this.own = [];
      this.ownView = [];
      this.ownViewDirty = false;
      this.talked = new Set();
      this.talkedView = new Set();
      this.talkedViewDirty = false;
      this.recoveryState = null;
      this.heldState = EMPTY_HELD_QUEUE;
      this.changeBaseEvent = null;
      this.changeBaseSeq = -1;
      this.changeEventsView = EMPTY_AGENT_EVENTS;
      this.lastNonRecoveryPromptSeq = undefined;
      this.tailEventsView = EMPTY_AGENT_EVENTS;
      this.reducer = this.fresh();
    }
    const before = this.own.length;
    const talkedBefore = this.talked.size;
    for (let index = this.consumed; index < events.length; index++) {
      const event = events[index];
      if (event.payload.type === "conversation") this.under = event.payload.id ?? null;
      else if (event.payload.type === "user_message") this.talked.add(this.under);
      if (!this.whole && !inConversation(event, this.under, this.conversation)) continue;
      this.own.push(event);
      this.reducer.push(event);
      this.applyDerivedEvent(event);
    }
    this.consumed = events.length;
    this.firstSeen = events[0];
    this.lastSeen = events[events.length - 1];
    // Defer copying `own` and `talked` until a caller actually reads them so
    // transcript-only consumers avoid O(N) array copies on every appended event.
    if (this.own.length !== before || !appended || appliedUsageUpdate) {
      this.ownViewDirty = true;
      this.ownVersion++;
      const last = this.own.length > 0 ? this.own[this.own.length - 1] : undefined;
      if (!last) this.tailEventsView = EMPTY_AGENT_EVENTS;
      else if (this.tailEventsView[0] !== last) this.tailEventsView = [last];
    }
    if (this.talked.size !== talkedBefore || !appended) this.talkedViewDirty = true;
    return this;
  }

  /** This conversation's events (`conversationEvents`): the same array until one is added. */
  events(): AgentEvent[] {
    if (this.ownViewDirty) {
      this.ownView = this.own.slice();
      this.ownViewDirty = false;
      cacheRecoveryForSnapshot(this.ownView, this.recoveryState);
      cacheHeldQueueForSnapshot(this.ownView, this.heldState);
    }
    return this.ownView;
  }

  /** Monotonic version incremented only when this conversation's own events change. */
  eventVersion(): number {
    return this.ownVersion;
  }

  /** Incremental recovery state for this conversation, matching `recoveryFromEvents(view.events())` in O(1). */
  recovery(): RecoveryKind | null {
    return this.recoveryState;
  }

  /** Incremental held follow-up queue for this conversation, matching `heldQueueFrom(view.events())` in O(1). */
  heldQueue(): HeldQueue {
    return this.heldState;
  }

  /**
   * Minimal 0-, 1-, or 2-event slice sufficient for `changeRange(events, fallbackBase)`,
   * keeping the same array reference across non-checkpoint/non-boundary events.
   */
  changeRangeEvents(): AgentEvent[] {
    return this.changeEventsView;
  }

  /** Sequence number of the latest non-queued, non-recovery `user_message` in this conversation. */
  lastUserTurnSeq(): number | undefined {
    return this.lastNonRecoveryPromptSeq;
  }

  /** Immutable 0- or 1-element array containing this conversation's newest event. */
  tailEvents(): readonly AgentEvent[] {
    return this.tailEventsView;
  }

  /** The conversations of the log, this one or not, with a message in them. */
  conversationsWithMessages(): ReadonlySet<string | null> {
    if (this.talkedViewDirty) {
      this.talkedView = new Set(this.talked);
      this.talkedViewDirty = false;
    }
    return this.talkedView;
  }

  transcript(live: boolean): Transcript {
    return this.reducer.snapshot(live);
  }
}

/** The line a chat shows while a compaction runs (`Transcript.compacting`), on the desktop and the phone. */
export const COMPACTING_LINE = "Compacting context…";

/**
 * What a compaction's row says, the same on the desktop and the phone
 * (#644). Null while it runs: the chat's `COMPACTING_LINE` says so then.
 */
export function compactionStatus(item: Extract<WorkItem, { kind: "compaction" }>): string | null {
  const lifecycle = item.lifecycle;
  if (lifecycle?.state === "item_started") return null;
  if (lifecycle?.state === "stopped") return `Compaction stopped: turn ${lifecycle.stoppedBy === "interrupted" ? "interrupted" : "failed"}`;
  if (lifecycle?.state === "unknown") return item.uncertain ? "Compaction status unknown: could not save status" : "Compaction status unknown";
  return "Context compacted";
}

/**
 * A call folded into a run of its kind says nothing of its own. One that
 * returned images shows them, and one an agent's safety check held for a
 * person says so (#775): each keeps a row of its own.
 */
function standsInGroup(call: ToolCall): boolean {
  return !call.result?.images?.length && !call.result?.safetyCheck;
}

/**
 * Runs of this many consecutive calls to one groupable tool fold into one row. Shorter runs keep a row per step, so a
 * turn reads as what the agent did, in order; only a long run of the same thing (many reads) is worth folding.
 */
export const GROUP_AT = 4;

/** Runs of `GROUP_AT` or more consecutive calls to one groupable tool fold into one row. */
export function groupWork(items: WorkItem[]): WorkItem[] {
  const output: WorkItem[] = [];
  let index = 0;
  while (index < items.length) {
    const item = items[index];
    if (item.kind === "tool" && GROUPABLE.has(item.call.name) && standsInGroup(item.call)) {
      let nextIndex = index + 1;
      const run: ToolCall[] = [item.call];
      while (nextIndex < items.length) {
        const next = items[nextIndex];
        if (next.kind === "tool" && next.call.name === item.call.name && standsInGroup(next.call)) {
          run.push(next.call);
          nextIndex++;
        } else break;
      }
      if (run.length >= GROUP_AT) {
        output.push({ kind: "tool_group", name: item.call.name, calls: run, key: `g${item.call.callId}` });
        index = nextIndex;
        continue;
      }
    }
    output.push(item);
    index++;
  }
  return output;
}

export function turnHasAnswer(turn: Turn): boolean {
  return turn.work.some((item) => item.kind === "text") || !!turn.finalText;
}

/**
 * What the agent says of a call it asks about: what the command does
 * (Claude's `description`) or why it wants it (Codex's `justification`). A
 * card shows it as the agent's, apart from why the card is up (#775).
 */
export function askAgentNote(ask: Pick<PendingAsk, "input">): string | null {
  const input = ask.input;
  if (!input || typeof input !== "object") return null;
  for (const name of ["justification", "description"]) {
    const value = (input as Record<string, unknown>)[name];
    if (typeof value === "string" && value.trim()) return value;
  }
  return null;
}

export function groupTargets(calls: ToolCall[]): string[] {
  const targets = new Set<string>();
  for (const call of calls) {
    const target = callTarget(call);
    if (target) targets.add(target);
  }
  return [...targets];
}

export function callTarget(call: ToolCall): string | undefined {
  const input = (call.input ?? {}) as Record<string, unknown>;
  for (const key of ["file_path", "path", "Path", "TargetFile", "notebook_path", "DirectoryPath", "SearchPath", "pattern", "command", "CommandLine", "cmd", "query", "Query", "url", "Url"]) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return undefined;
}

const messageTimeFormatters = new Map<string, { short: Intl.DateTimeFormat; full: Intl.DateTimeFormat }>();

function getMessageTimeFormatters(locales?: string, timeZone?: string) {
  const key = `${locales ?? ""}\0${timeZone ?? ""}`;
  let pair = messageTimeFormatters.get(key);
  if (!pair) {
    if (messageTimeFormatters.size >= 32) messageTimeFormatters.clear();
    pair = {
      short: new Intl.DateTimeFormat(locales, { timeStyle: "short", timeZone }),
      full: new Intl.DateTimeFormat(locales, { dateStyle: "full", timeStyle: "long", timeZone }),
    };
    messageTimeFormatters.set(key, pair);
  }
  return pair;
}

/** Local display of an authoritative event time. Unzoned/invalid legacy values are unknown. */
export function messageTime(ts?: string, locales?: string, timeZone?: string): { short: string; full: string; iso: string } | undefined {
  if (!ts || !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(ts)) return undefined;
  const date = new Date(ts);
  if (!Number.isFinite(date.getTime())) return undefined;
  const formatters = getMessageTimeFormatters(locales, timeZone);
  return {
    short: formatters.short.format(date),
    full: formatters.full.format(date),
    iso: date.toISOString(),
  };
}

export type TranscriptMarkdownMode = "concise" | "full";

export interface SerializedTranscript {
  markdown: string;
  turnCount: number;
  messageCount: number;
}

function serializeToolCallMarkdown(call: ToolCall): string {
  const target = callTarget(call);
  const heading = target ? `### Tool: ${call.name} (\`${target.split("\n")[0]}\`)` : `### Tool: ${call.name}`;
  const parts = [heading];
  if (call.input != null && typeof call.input === "object" && Object.keys(call.input as Record<string, unknown>).length > 0) {
    parts.push(`\`\`\`json\n${JSON.stringify(call.input, null, 2)}\n\`\`\``);
  } else if (typeof call.input === "string" && call.input.trim()) {
    parts.push(`\`\`\`\n${call.input.trim()}\n\`\`\``);
  }
  if (call.edits?.length) {
    const files = [...new Set(call.edits.map((edit) => edit.path).filter(Boolean))];
    if (files.length) parts.push(`Edited: ${files.map((file) => `\`${file}\``).join(", ")}`);
  }
  if (call.result) {
    const output = call.result.text.trim();
    if (output) {
      parts.push(call.result.isError ? `Error output:\n\`\`\`\n${output}\n\`\`\`` : `\`\`\`\n${output}\n\`\`\``);
    } else if (call.result.isError) {
      parts.push("Tool returned an error.");
    }
  }
  return parts.join("\n\n");
}

function conciseReplyOf(turn: Turn): string {
  const parts = turn.work.flatMap((item) =>
    item.kind === "text" || item.kind === "message"
      ? [item.kind === "message" ? `> ${item.text.trim().replace(/\n/g, "\n> ")}` : item.text.trim()]
      : [],
  );
  if (turn.finalText?.trim() && parts.at(-1) !== turn.finalText.trim()) parts.push(turn.finalText.trim());
  if (turn.detail?.trim()) parts.push(turn.detail.trim());
  return parts.filter(Boolean).join("\n\n");
}

function fullTurnBlocks(turn: Turn, agent: string): { blocks: string[]; hasAgentOutput: boolean } {
  const sections: string[] = [];
  for (const item of turn.work) {
    switch (item.kind) {
      case "text":
        if (item.text.trim()) sections.push(item.text.trim());
        break;
      case "reasoning":
        if (item.text.trim()) {
          sections.push(`> **Reasoning**\n> ${item.text.trim().replace(/\n/g, "\n> ")}`);
        }
        break;
      case "tool":
        sections.push(serializeToolCallMarkdown(item.call));
        break;
      case "tool_group":
        for (const call of item.calls) sections.push(serializeToolCallMarkdown(call));
        break;
      case "message":
        if (item.text.trim()) {
          sections.push(`> **${item.author?.displayName ?? "You"} (mid-turn):** ${item.text.trim().replace(/\n/g, "\n> ")}`);
        }
        break;
      case "shell": {
        const lines: string[] = [];
        if (item.command?.trim()) lines.push(`$ ${item.command.trim()}`);
        if (item.stdout.trim()) lines.push(item.stdout.trim());
        if (item.stderr.trim()) lines.push(item.stderr.trim());
        if (lines.length) sections.push(`### Shell${item.exitCode != null ? ` (exit ${item.exitCode})` : ""}\n\n\`\`\`\n${lines.join("\n")}\n\`\`\``);
        break;
      }
      case "background_task_cancelled": {
        const lines: string[] = [];
        if (item.command?.trim()) lines.push(`$ ${item.command.trim()}`);
        if (item.output?.trim()) lines.push(item.output.trim());
        const body = lines.length ? `\n\n\`\`\`\n${lines.join("\n")}\n\`\`\`` : "";
        sections.push(`### Cancelled background task: ${item.label}${body}`);
        break;
      }
      case "compaction": {
        const tokens = item.preTokens != null && item.postTokens != null ? ` (${item.preTokens} → ${item.postTokens} tokens)` : "";
        sections.push(`*Context compacted${tokens}*`);
        break;
      }
      case "subagent":
        sections.push(`*Subagent: ${item.label ?? item.agentId}*`);
        break;
      case "error":
        if (item.text.trim()) {
          const detail = item.detail?.trim() ? `\n\n\`\`\`\n${item.detail.trim()}\n\`\`\`` : "";
          sections.push(`> **Error:** ${item.text.trim()}${detail}`);
        }
        break;
      default:
        break;
    }
  }
  if (turn.finalText?.trim() && sections.at(-1) !== turn.finalText.trim()) sections.push(turn.finalText.trim());
  if (turn.detail?.trim() && !sections.some((section) => section.includes(turn.detail!.trim()))) {
    sections.push(`\`\`\`\n${turn.detail.trim()}\n\`\`\``);
  }
  if (!sections.length) return { blocks: [], hasAgentOutput: false };
  return { blocks: [`## ${agent}\n\n${sections.join("\n\n")}`], hasAgentOutput: true };
}

/**
 * Serialise a conversation event log to Markdown for clipboard export (PRO-232).
 * `concise` keeps prompts and assistant replies; `full` also includes reasoning,
 * tool calls with inputs/outputs, shell runs, compactions, and errors.
 */
export function serializeTranscriptMarkdown(
  events: AgentEvent[],
  options: { mode: TranscriptMarkdownMode; agent: string; conversationId?: string | null },
): SerializedTranscript {
  const { turns } = buildTranscript(events, false, { conversationId: options.conversationId ?? null });
  const blocks: string[] = [];
  let turnCount = 0;
  let messageCount = 0;

  for (const turn of turns) {
    const turnBlocks: string[] = [];
    const prompt = turn.prompt?.text.trim();
    if (prompt) {
      turnBlocks.push(`## ${turn.prompt?.author?.displayName ?? "You"}\n\n${prompt}`);
      messageCount++;
    }
    if (options.mode === "concise") {
      const reply = conciseReplyOf(turn);
      if (reply) {
        turnBlocks.push(`## ${options.agent}\n\n${reply}`);
        messageCount++;
      }
    } else {
      const full = fullTurnBlocks(turn, options.agent);
      if (full.hasAgentOutput) {
        turnBlocks.push(...full.blocks);
        messageCount++;
      }
    }
    if (turnBlocks.length) {
      blocks.push(...turnBlocks);
      turnCount++;
    }
  }

  return { markdown: blocks.join("\n\n"), turnCount, messageCount };
}
