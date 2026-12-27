import type { Token } from "marked";
import { callTarget, compactionStatus, swarmLaunchGoal, swarmUpdate, withoutStatusBlock, type Delivery, type ToolCall, type Turn, type WorkItem } from "@terminalx/portable/transcript";
import { attachmentLinkPath, extractMentionedMedia } from "../data/media-path";
import { markdownBlocks, textChunks } from "./markdown-blocks";
import { extractTurnFocus, extractTurnSteps, type RunningStepItem } from "./turn-steps";

/**
 * Where a message of the reader's is, said under it (design 22.03): `delivered`
 * once the Mac has it, a small tick; `queued` while it waits for the agent.
 * None when that is not known (delivery unconfirmed) or it was never sent.
 */
export type MessageDelivery = "delivered" | "queued";

export type TurnRow = { key: string; startsTurn: boolean; ts?: string } & (
  /** `note`: under the last of a message's rows, what became of it on its way to the agent (#722). */
  /** `images`: under the first of a message's rows, the images sent with it. */
  /** `delivery`: under the last of a message's rows, where the message is. */
  | { kind: "prompt"; text: string; note?: string; steered?: string; images?: { url: string; name?: string }[]; delivery?: MessageDelivery }
  | { kind: "markdown"; token: Token }
  | { kind: "work"; item: WorkItem }
  /** Consecutive tool calls, folded into one line ("Ran 2 commands") that opens to show each. */
  | { kind: "calls"; calls: ToolCall[] }
  /** Desktop-parity expandable work fold ("Working for 2s >" / "Worked for 13s >") with nested step details. */
  | { kind: "activity_fold"; turn: Turn; items: WorkItem[]; steps: RunningStepItem[] | null; focus: string | null }
  /** Published session artifact card (`terminalx.artifact.publish`), kept visible outside folds. */
  | { kind: "artifact_published"; call: ToolCall }
);

/** Whether a tool call published a session artifact that should stay visible as a standalone card. */
export function isArtifactPublishCall(call: ToolCall): boolean {
  return call.name.trim() === "terminalx.artifact.publish";
}

/** What became of a message of the reader's on its way to the agent, in a line (#722). */
export function deliveryNote(delivery: Delivery): string | undefined {
  if (delivery.replaced) return "Not answered: the agent dropped this turn before replying, and took a later prompt in its place.";
  if (delivery.unconfirmed) return "Delivery was not confirmed. Check the conversation before sending again.";
  if (delivery.withdrawn) return "Not sent: the agent was stopped before it took this message.";
  if (delivery.inputOccupied && delivery.inputChoice) return "Waiting: the agent is asking a question in its terminal. Answer it there, and this message goes in after.";
  if (delivery.inputOccupied) return "Waiting: the agent's input box already has text in it. Send or clear that text in the terminal, and this message goes in after it.";
  if (delivery.sent !== undefined) return "Changed on the way: this is what the agent received.";
  return undefined;
}

/**
 * Where a message in the transcript is. Being in the transcript at all means
 * the Mac recorded it; `waiting` is a message still queued for the agent.
 * - Unconfirmed: the acknowledgement was lost, so no tick is claimed.
 * - Withdrawn: it was never typed, so it is neither delivered nor waiting.
 * - Waiting on an occupied input box: still queued.
 */
export function messageDelivery(delivery: Delivery, waiting: boolean): MessageDelivery | undefined {
  if (delivery.unconfirmed || delivery.withdrawn) return undefined;
  if (waiting || delivery.inputOccupied) return "queued";
  return "delivered";
}

/** A call a run folds without losing anything: one an agent's safety check held, that returned images, or that published an artifact keeps a row of its own (#775). */
export function folds(call: ToolCall): boolean {
  return !call.result?.safetyCheck && !call.result?.images?.length && !isArtifactPublishCall(call);
}

const SHELL_NAMES = new Set(["Bash", "shell", "exec_command", "local_shell", "run_command", "run_shell_command", "execute", "commandExecution", "terminal"]);
function stripToolPrefix(name: string): string {
  const trimmed = name.trim();
  const dunder = trimmed.lastIndexOf("__");
  const afterDunder = dunder >= 0 ? trimmed.slice(dunder + 2) : trimmed;
  const colon = afterDunder.lastIndexOf(":");
  return colon >= 0 ? afterDunder.slice(colon + 1) : afterDunder;
}
type CallKind = "command" | "read" | "edit" | "search" | "web" | "agent" | "plan" | "question" | "tool";
function callKind(call: ToolCall): CallKind {
  const base = stripToolPrefix(call.name);
  if (call.toolType === "shell" || SHELL_NAMES.has(base)) return "command";
  if (call.toolType === "file_read" || base === "Read" || base === "read" || base === "read_file" || base === "view_file") return "read";
  if (call.toolType === "file_edit" || call.toolType === "file_write" || base === "Edit" || base === "Write" || base === "edit" || base === "edit_file" || base === "write_file" || base === "apply_patch") return "edit";
  if (call.toolType === "search" || base === "Grep" || base === "search" || base === "grep_search") return "search";
  if (call.toolType === "web" || base === "WebFetch" || base === "WebSearch" || base === "fetch" || base === "search_web") return "web";
  if (call.toolType === "subagent_spawn" || base === "Agent" || base === "Task" || base === "invoke_subagent") return "agent";
  if (call.toolType === "plan" || base === "TodoWrite" || base === "update_steps" || base === "update_plan") return "plan";
  if (call.toolType === "question" || base === "AskUserQuestion" || base === "ask_question") return "question";
  return "tool";
}

/** How a run of calls of one kind reads, past tense: [one, many]. */
const PHRASES: Record<CallKind, [string, (count: number) => string]> = {
  command: ["ran a command", (n) => `ran ${n} commands`],
  read: ["read a file", (n) => `read ${n} files`],
  edit: ["edited a file", (n) => `edited ${n} files`],
  search: ["searched once", (n) => `searched ${n} times`],
  web: ["looked something up on the web", (n) => `looked up ${n} things on the web`],
  agent: ["started an agent", (n) => `started ${n} agents`],
  plan: ["updated the plan", (n) => `updated the plan ${n} times`],
  question: ["asked a question", (n) => `asked ${n} questions`],
  tool: ["used a tool", (n) => `used ${n} tools`],
};

const capitalized = (text: string) => text ? text[0].toUpperCase() + text.slice(1) : text;

/**
 * The folded line for a run of calls: "Ran 2 commands", "Ran 2 commands, read
 * a file". Kinds keep the order the agent first used them in. A single call is
 * named in the agent's words (`callDescription`). A run whose last call is
 * still going says so; one the agent stopped says that.
 */
export function callsLabel(calls: readonly ToolCall[]): string {
  const counts = new Map<CallKind, number>();
  for (const call of calls) { const kind = callKind(call); counts.set(kind, (counts.get(kind) ?? 0) + 1); }
  const said = calls.length === 1 ? callDescription(calls[0])
    : capitalized([...counts].map(([kind, count]) => count === 1 ? PHRASES[kind][0] : PHRASES[kind][1](count)).join(", "));
  const last = calls[calls.length - 1];
  if (!last) return said;
  if (last.abandoned) return `${said} · stopped`;
  if (!last.result) return `${said} · running`;
  return said;
}

const inputOf = (call: ToolCall): Record<string, unknown> => call.input && typeof call.input === "object" ? call.input as Record<string, unknown> : {};

/**
 * What a call ran, whole: a shell command (a Codex argv as the shell line it
 * runs), otherwise what it worked on, a path or pattern or URL. Undefined
 * when the call names nothing.
 */
export function callCommand(call: ToolCall): string | undefined {
  const input = inputOf(call);
  const command = input.command ?? input.CommandLine;
  if (Array.isArray(command) && command.every((part) => typeof part === "string") && command.length) {
    // `["bash", "-lc", "<line>"]` is how Codex runs a shell line: the line is the command.
    const shellLine = command.length === 3 && /(^|\/)(ba|z)?sh$/.test(command[0]) && /^-l?c$/.test(command[1]);
    return shellLine ? command[2] : command.join(" ");
  }
  if (typeof command === "string" && command.trim()) return command;
  return callTarget(call);
}

/**
 * The agent's plain words for a call: what it said the command does (Claude's
 * `description`, Antigravity's `toolSummary`) or why it ran it (Codex's
 * `justification`), else the call's title when that says more than the command
 * does, else what kind of call it was ("Ran a command").
 */
export function callDescription(call: ToolCall): string {
  const input = inputOf(call);
  for (const name of ["toolSummary", "description", "justification", "summary", "title"]) {
    const value = input[name];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  const title = call.title?.trim();
  const command = callCommand(call);
  if (title && title !== command && title !== call.name) return title;
  return capitalized(PHRASES[callKind(call)][0]);
}

/** The first line of a command, and whether anything was left off it: what the folded-open row shows until tapped. */
export function commandFirstLine(command: string): { line: string; cut: boolean } {
  const trimmed = command.trim();
  const end = trimmed.indexOf("\n");
  return end === -1 ? { line: trimmed, cut: false } : { line: `${trimmed.slice(0, end).trimEnd()} …`, cut: true };
}

/** The calls in a run of work items: a run of one tool, which `groupWork` folded, counts call by call. */
const runCalls = (item: WorkItem): ToolCall[] | null => item.kind === "tool" ? [item.call] : item.kind === "tool_group" ? item.calls : null;

const turnRowsCache = new WeakMap<Turn, TurnRow[]>();
const richTurnRowsCache = new WeakMap<Turn, TurnRow[]>();

// A turn is a grouping for transcript semantics, not a virtualization unit.
// Give the list individual message blocks with stable keys during streaming,
// tool completion, reconnects, and insertion of earlier turns.
export function turnRows(turn: Turn): TurnRow[] {
  return buildTurnRows(turn, false);
}

/**
 * Desktop-parity transcript rows for a turn: groups tool calls, reasoning,
 * subagents, and step checklists into a single expandable `activity_fold` row.
 */
export function richTurnRows(turn: Turn): TurnRow[] {
  return buildTurnRows(turn, true);
}

function isFailedTurn(turn: Turn): boolean {
  return Boolean(turn.completed && turn.completed.status !== "ok" && turn.completed.status !== "aborted");
}

function pushTextWorkItem(rows: TurnRow[], item: Extract<WorkItem, { text: string }>): void {
  const chunks = textChunks(item.text);
  const distinctDetail = item.kind === "error" && item.detail?.trim() && item.detail.trim() !== item.text.trim()
    ? item.detail.trim()
    : undefined;
  for (const [index, text] of chunks.entries()) {
    const chunkItem = item.kind === "error"
      ? { ...item, text, detail: index === chunks.length - 1 ? distinctDetail : undefined }
      : { ...item, text };
    rows.push({ key: `${item.key}:${index}`, kind: "work", item: chunkItem, startsTurn: false });
  }
}

function appendTurnFinal(
  rows: TurnRow[],
  turn: Turn,
  addMarkdown: (key: string, text: string, seq: number, ts?: string) => void,
): void {
  const finalText = turn.finalText;
  if (!finalText) return;
  if (isFailedTurn(turn)) {
    const trimmed = finalText.trim();
    if (!trimmed) return;
    const matchingError = [...turn.work].reverse().find(
      (item): item is Extract<WorkItem, { kind: "error" }> => item.kind === "error" && item.text.trim() === trimmed,
    );
    if (matchingError) {
      const turnDetail = turn.detail?.trim();
      if (turnDetail && !matchingError.detail?.trim() && turnDetail !== matchingError.text.trim()) {
        for (let i = rows.length - 1; i >= 0; i--) {
          const row = rows[i];
          if (row.kind === "work" && row.item.kind === "error" && row.key.startsWith(`${matchingError.key}:`)) {
            rows[i] = { ...row, item: { ...row.item, detail: turnDetail } };
            break;
          }
        }
      }
      return;
    }
  }
  addMarkdown(`final:${turn.key}`, finalText, turn.completed?.seq ?? turn.seq);
}

function buildTurnRows(turn: Turn, richFold: boolean): TurnRow[] {
  const cache = richFold ? richTurnRowsCache : turnRowsCache;
  const cached = cache.get(turn);
  if (cached) return cached;
  const rows: TurnRow[] = [];
  const seenMedia = new Set<string>();
  const registerMedia = (paths: readonly string[]) => {
    for (const raw of paths) {
      const norm = attachmentLinkPath(raw)?.path ?? raw;
      if (norm) seenMedia.add(norm);
    }
  };
  // Pre-register explicit tool media items so assistant text mentions do not duplicate them.
  for (const item of turn.work) {
    if (item.kind === "media") registerMedia(item.paths);
  }
  const emitMentionedMedia = (key: string, text: string, seq: number, excludeUrls?: readonly { url: string }[]) => {
    const mentioned = extractMentionedMedia(text);
    if (!mentioned.length) return;
    const excluded = new Set<string>();
    for (const img of excludeUrls ?? []) {
      const norm = attachmentLinkPath(img.url)?.path ?? img.url;
      if (norm) excluded.add(norm);
    }
    const fresh: string[] = [];
    for (const entry of mentioned) {
      if (seenMedia.has(entry.path) || excluded.has(entry.path)) continue;
      seenMedia.add(entry.path);
      fresh.push(entry.path);
    }
    if (!fresh.length) return;
    rows.push({
      key: `media:${key}`,
      kind: "work",
      item: { kind: "media", key: `media:${key}`, seq, paths: fresh },
      startsTurn: false,
    });
  };

  const goal = turn.prompt && swarmLaunchGoal(turn.prompt.text);
  const prompt = turn.prompt && goal ? { ...turn.prompt, text: goal } : turn.prompt;
  const addMarkdown = (key: string, text: string, seq: number, ts?: string) => {
    const visible = swarmUpdate(withoutStatusBlock(text)).text;
    if (!visible.trim()) return;
    for (const [index, token] of markdownBlocks(visible).entries()) {
      rows.push({ key: `${key}:${index}`, kind: "markdown", token, startsTurn: false, ts: index === 0 ? ts : undefined });
    }
    emitMentionedMedia(key, visible, seq);
  };
  const lastTextIndex = turn.live ? turn.work.reduce((last, item, idx) => (item.kind === "text" ? idx : last), -1) : -1;
  const hasRunningTool = turn.live && turn.work.some(
    (item) =>
      (item.kind === "tool" && !item.call.result && !item.call.abandoned) ||
      (item.kind === "tool_group" && item.calls.some((c) => !c.result && !c.abandoned)) ||
      (item.kind === "subagent" && !item.done),
  );
  const steeredNoteFor = (item: WorkItem, index: number): string | undefined => {
    if (!turn.live || item.kind !== "message" || index <= lastTextIndex || item.replaced || item.withdrawn) return undefined;
    return hasRunningTool
      ? "Sent mid-turn · waiting for the current tool to finish"
      : "Sent mid-turn · waiting for the next step";
  };
  /** The reader's words, a row per chunk: images on the first, what became of it and where it is on the last. */
  const addMessage = (
    key: string,
    message: { text: string; seq?: number; messageTs?: string; images?: { url: string; name?: string }[] } & Delivery,
    waiting: boolean,
    steered?: string,
  ) => {
    const chunks = message.text ? textChunks(message.text) : [""];
    for (const [index, text] of chunks.entries()) {
      rows.push({
        key: `${key}:${index}`,
        kind: "prompt",
        text,
        startsTurn: false,
        ts: index === 0 ? message.messageTs : undefined,
        ...(index === 0 && steered ? { steered } : {}),
        ...(index === 0 && message.images?.length ? { images: message.images } : {}),
      });
    }
    const last = rows[rows.length - 1];
    if (last?.kind === "prompt") {
      const note = deliveryNote(message);
      if (note) last.note = note;
      const delivery = messageDelivery(message, waiting);
      if (delivery) last.delivery = delivery;
    }
    if (message.text) {
      emitMentionedMedia(key, message.text, message.seq ?? turn.seq, message.images);
    }
  };

  if (richFold) {
    const turnSteps = extractTurnSteps(turn.work);
    const turnFocus = extractTurnFocus(turn.work);
    const isSuppressedCall = (call: ToolCall, itemKey: string) =>
      Boolean(
        turnSteps?.allKeys.has(itemKey) ||
        turnSteps?.allKeys.has(call.callId) ||
        turnFocus?.allKeys.has(itemKey) ||
        turnFocus?.allKeys.has(call.callId),
      );
    const activityItems: WorkItem[] = [];
    const heldSafetyCalls: ToolCall[] = [];
    const otherWork: ({ kind: "work"; item: WorkItem; index: number } | { kind: "artifact_published"; call: ToolCall })[] = [];
    const hasToolOrSteps =
      turnSteps !== null ||
      turnFocus !== null ||
      turn.work.some((item) => item.kind === "tool" || item.kind === "tool_group" || item.kind === "subagent");
    for (let index = 0; index < turn.work.length; index++) {
      const item = turn.work[index];
      if (item.kind === "compaction" && compactionStatus(item) === null) continue;
      if (item.kind === "tool") {
        if (isArtifactPublishCall(item.call)) {
          otherWork.push({ kind: "artifact_published", call: item.call });
          continue;
        }
        if (isSuppressedCall(item.call, item.key)) continue;
        if (!folds(item.call)) {
          heldSafetyCalls.push(item.call);
          continue;
        }
        activityItems.push(item);
        continue;
      }
      if (item.kind === "tool_group") {
        const visibleCalls: ToolCall[] = [];
        for (const call of item.calls) {
          if (isArtifactPublishCall(call)) {
            otherWork.push({ kind: "artifact_published", call });
            continue;
          }
          if (isSuppressedCall(call, `${item.key}:${call.callId}`)) continue;
          if (!folds(call)) {
            heldSafetyCalls.push(call);
            continue;
          }
          visibleCalls.push(call);
        }
        if (visibleCalls.length > 0) {
          activityItems.push({ ...item, calls: visibleCalls });
        }
        continue;
      }
      if (item.kind === "subagent" || (item.kind === "reasoning" && hasToolOrSteps)) {
        activityItems.push(item);
        continue;
      }
      otherWork.push({ kind: "work", item, index });
    }

    if (prompt) addMessage(`prompt:${prompt.seq}`, prompt, false);

    const hasFold =
      activityItems.length > 0 ||
      turnSteps !== null ||
      turnFocus !== null;
    if (hasFold) {
      rows.push({
        key: `fold:${turn.key}`,
        kind: "activity_fold",
        turn,
        items: activityItems,
        steps: turnSteps?.items ?? null,
        focus: turnFocus?.focus || null,
        startsTurn: false,
      });
    }
    for (const call of heldSafetyCalls) {
      rows.push({ key: `calls:${call.callId}`, kind: "calls", calls: [call], startsTurn: false });
    }
    for (const entry of otherWork) {
      if (entry.kind === "artifact_published") {
        rows.push({ key: `artifact:${entry.call.callId}`, kind: "artifact_published", call: entry.call, startsTurn: false });
        continue;
      }
      const { item, index } = entry;
      if (item.kind === "text") addMarkdown(item.key, item.text, item.seq, item.messageTs);
      else if (item.kind === "message") addMessage(item.key, item, false, steeredNoteFor(item, index));
      else if (item.kind === "queued") addMessage(item.key, item, true);
      else if ("text" in item) pushTextWorkItem(rows, item);
      else rows.push({ key: item.key, kind: "work", item, startsTurn: false });
    }
    appendTurnFinal(rows, turn, addMarkdown);
    if (rows.length) rows[0].startsTurn = true;
    cache.set(turn, rows);
    return rows;
  }

  /** The run of calls being folded, until something that is not a call ends it. */
  let run: Extract<TurnRow, { kind: "calls" }> | null = null;
  if (prompt) addMessage(`prompt:${prompt.seq}`, prompt, false);
  for (let index = 0; index < turn.work.length; index++) {
    const item = turn.work[index];
    const calls = runCalls(item);
    if (calls) {
      for (const call of calls) {
        if (isArtifactPublishCall(call)) {
          rows.push({ key: `artifact:${call.callId}`, kind: "artifact_published", call, startsTurn: false });
          run = null;
          continue;
        }
        if (!folds(call)) {
          // Drawn open, on its own: it ends the run before it, and nothing joins it.
          rows.push({ key: `calls:${call.callId}`, kind: "calls", calls: [call], startsTurn: false });
          run = null;
          continue;
        }
        // The run keeps its first call's key as it grows, so the row it already drew is not remounted.
        if (run) run.calls.push(call);
        else { run = { key: `calls:${call.callId}`, kind: "calls", calls: [call], startsTurn: false }; rows.push(run); }
      }
      continue;
    }
    // A compaction that runs has no row of its own: the conversation's "Compacting context…" line stands for it.
    if (item.kind === "compaction" && compactionStatus(item) === null) continue;
    run = null;
    if (item.kind === "text") addMarkdown(item.key, item.text, item.seq, item.messageTs);
    // A message the agent took mid-turn, or one still queued for it, is the reader's, drawn like the prompt.
    else if (item.kind === "message") addMessage(item.key, item, false, steeredNoteFor(item, index));
    else if (item.kind === "queued") addMessage(item.key, item, true);
    else if ("text" in item) pushTextWorkItem(rows, item);
    else rows.push({ key: item.key, kind: "work", item, startsTurn: false });
  }
  appendTurnFinal(rows, turn, addMarkdown);
  if (rows.length) rows[0].startsTurn = true;
  cache.set(turn, rows);
  return rows;
}
