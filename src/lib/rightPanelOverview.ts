import { extractTurnSteps, type RunningStepItem } from "@/components/chat/RunningStepsBox";
import type { LocalArtifactRecord } from "@/lib/localArtifacts";
import type { SwarmWorker } from "@/lib/swarmBoard";
import { shellCommandInput } from "@/lib/shellCommand";
import { prIdentity } from "@/lib/sessionPrs";
import {
  backgroundTaskReport,
  ConversationView,
  isAppendOnlyContinuation,
  type ToolCall,
  type Transcript,
  type Turn,
  type WorkItem,
} from "@/lib/transcript";
import type { AgentEvent } from "@/types/events";
import type {
  RightPanelArtifactSummary,
  RightPanelBackgroundTask,
  RightPanelGoalSummary,
  RightPanelPullRequestSummary,
  RightPanelSubagentSummary,
  RightPanelUploadSummary,
} from "@/components/layout/RightPanelNewTabHub";

const PR_URL_RE = /https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)/g;
const PR_URL_SINGLE_RE = /https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)/;
const PR_ACTION_BEFORE_RE = /\b(merged|closed)\s+\[?(?:PR\s+)?#(\d+)\]?\s*\($/i;
const PR_HASH_NUM_RE = /#(\d+)/g;
const PR_MERGED_TAIL_RE = /^[^#\n]{0,80}\bmerged\b/i;
const PR_CLOSED_TAIL_RE = /^[^#\n]{0,80}\bclosed\b/i;
const PR_DRAFT_TAIL_RE = /^[\s\S][^\n]{0,80}\bdraft\b/i;
const PR_INLINE_TITLE_TAIL_RE = /\s*[—–:-]\s*`?([^\n`*]+)/y;
const PR_CREATING_DRAFT_RE = /Creating draft pull request/i;
const PR_STATUS_DRAFT_RE = /Status:\s*Draft/i;
const PR_DRAFT_WORD_RE = /draft/i;
const PR_DRAFT_NUM_RE = /draft\s+pr\s+#?(\d+)/gi;
const SUBAGENT_TOOL_NAMES = new Set(["invoke_subagent", "Agent", "Task", "spawn_agent"]);
const SHELL_TOOL_NAMES = new Set(["execute", "run_command", "Bash", "bash", "execute_command", "shell"]);
const ARTIFACT_WRITE_TOOLS = new Set(["write_file", "Write"]);
const TASK_ID_RE = /(?:task id|background with id):\s*([^\s"'`.,;]+)/i;
const OUTPUT_FILE_RE = /(?:Output is being written to|Task logs are available at|Output file|output_file|Log file):\s*(?:"([^"]+)"|'([^']+)'|`([^`]+)`|([^\s\r\n]+))/i;
const OUTPUT_FILE_TAG_RE = /<output-file>([^<]+)<\/output-file>/i;
const NON_ZERO_EXIT_RE = /Command exited with code ([1-9]\d*)/i;

function extractOutputFilePath(result: ToolCall["result"], text: string): string | undefined {
  const structured =
    result?.structured && typeof result.structured === "object"
      ? (result.structured as Record<string, unknown>)
      : null;
  const fromStructured =
    (typeof structured?.outputFile === "string" && structured.outputFile.trim()) ||
    (typeof structured?.output_file === "string" && structured.output_file.trim()) ||
    "";
  if (fromStructured) return fromStructured;
  const tagMatch = text.match(OUTPUT_FILE_TAG_RE);
  if (tagMatch?.[1]?.trim()) return tagMatch[1].trim();
  const match = text.match(OUTPUT_FILE_RE);
  const raw = (match?.[1] || match?.[2] || match?.[3] || match?.[4] || "").trim().replace(/^file:\/\//i, "");
  if (!raw) return undefined;
  return raw.replace(/[.,;)\]]+$/, "") || undefined;
}

function meaningfulTaskOutput(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  // Filter pure launch-status boilerplate lines so we only keep real command output.
  const lines = trimmed.split(/\r?\n/);
  const kept = lines.filter((line) => {
    const l = line.trim();
    if (!l) return true;
    if (/^Tool is running as a background task with task id:/i.test(l)) return false;
    if (/^Task Description:/i.test(l)) return false;
    if (/^Command (?:running in|was moved to the) background with ID:/i.test(l)) return false;
    if (/^Output is being written to:/i.test(l)) return false;
    if (/^Task logs are available at:/i.test(l)) return false;
    if (/^Log output:$/i.test(l)) return false;
    return true;
  });
  const cleaned = kept.join("\n").trim();
  return cleaned || undefined;
}

function normalizeToolName(name: string): string {
  const trimmed = name.trim();
  const idx = trimmed.lastIndexOf("__");
  const base = idx >= 0 ? trimmed.slice(idx + 2) : trimmed;
  return base.replace(/^Run\s+/i, "");
}

function* iterWorkToolCalls(work: readonly WorkItem[]): Iterable<ToolCall> {
  for (const item of work) {
    if (item.kind === "tool") {
      yield item.call;
    } else if (item.kind === "tool_group") {
      for (const call of item.calls) yield call;
    }
  }
}

function hasNonZeroExit(result: ToolCall["result"], resultText: string): boolean {
  if (result?.exitCode != null && result.exitCode !== 0) return true;
  return NON_ZERO_EXIT_RE.test(resultText);
}

/** Turn a filename or slug (`media_1796741545827_e3513cbd.png` or `ui-audit.md`) into a readable title. */
export function humanizeLabel(raw: string): string {
  const leaf = raw.replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? raw;
  const stem = leaf.replace(/\.[a-z0-9]{1,6}$/i, "");
  const cleaned = stem.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return leaf || raw;
  return cleaned
    .split(" ")
    .map((word) => (word.length > 0 ? word[0].toUpperCase() + word.slice(1) : word))
    .join(" ");
}

const PR_CREATE_TITLE_RE = /(?:^|\s)(?:--title|-t)(?:=|\s+)(?:"([^"]+)"|'([^']+)')/;
const PR_CREATE_CMD_RE = /\bgh\s+pr\s+create\b/i;
const PR_CREATE_DRAFT_RE = /(?:^|\s)(?:--draft|-d)(?:\s|$)/;
const PR_JSON_OBJECT_RE = /\{[^{}]*"url"\s*:\s*"https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+"[^{}]*\}/g;

const overviewViews = new WeakMap<readonly AgentEvent[], ConversationView>();

/**
 * Maintain an incremental whole-log `ConversationView` per `events` array so
 * Right Panel overview refreshes reuse immutable `Turn` snapshots instead of
 * replaying the entire event history on every committed event.
 */
export function getOverviewTranscript(events: readonly AgentEvent[]): Transcript | undefined {
  if (events.length === 0) {
    overviewViews.delete(events);
    return undefined;
  }
  let view = overviewViews.get(events);
  if (!view) {
    view = new ConversationView(null, false, true);
    overviewViews.set(events, view);
  }
  return view.update(events as AgentEvent[]).transcript(false);
}

// gh may print a single PR, an array, or the grouped output of "pr status".
// Parse the whole document before considering individual lines so nested
// fields and pretty-printed rows survive terminal formatting.
function parsePrJson(text: string): Record<string, unknown>[] | null {
  try {
    const value = JSON.parse(text);
    const rows = Array.isArray(value) ? value :
      value?.url ? [value] : [value?.currentBranch, value?.createdBy, value?.needsReview].flat();
    return rows.filter((row) => row && typeof row === "object");
  } catch {
    return null;
  }
}

function* prJsonRows(blob: string): Generator<Record<string, unknown>> {
  if (!blob.includes('"url"')) return;
  // Discard command output labels and trailing diagnostics around the JSON.
  const start = blob.search(/[\[{]/);
  if (start < 0) return;
  const end = Math.max(blob.lastIndexOf("}"), blob.lastIndexOf("]"));
  const document = parsePrJson(blob.slice(start, end + 1));
  if (document) {
    yield* document;
    return;
  }

  // Preserve command order in mixed output. Only scan the text between
  // complete JSON lines for embedded, possibly multi-line flat objects.
  let offset = 0;
  for (const line of blob.matchAll(/^.*"url".*$/gm)) {
    const rows = parsePrJson(line[0]);
    if (!rows?.length) continue;
    yield* embeddedPrRows(blob.slice(offset, line.index));
    yield* rows;
    offset = line.index + line[0].length;
  }
  yield* embeddedPrRows(blob.slice(offset));
}

function* embeddedPrRows(text: string) {
  if (!text.includes('"url"')) return;
  for (const fragment of text.matchAll(PR_JSON_OBJECT_RE)) {
    yield* (parsePrJson(fragment[0]) ?? []);
  }
}

function extractEventTextBlobs(payload: Record<string, unknown>): string[] {
  const blobs: string[] = [];
  if (typeof payload.text === "string" && payload.text) blobs.push(payload.text);
  if (typeof payload.finalText === "string" && payload.finalText) blobs.push(payload.finalText);
  if (typeof payload.content === "string" && payload.content) blobs.push(payload.content);
  if (Array.isArray(payload.blocks)) {
    for (const block of payload.blocks) {
      if (block && typeof block === "object" && typeof (block as Record<string, unknown>).text === "string") {
        blobs.push((block as Record<string, unknown>).text as string);
      }
    }
  }
  const result = payload.result as Record<string, unknown> | undefined;
  if (result) {
    if (typeof result.text === "string" && result.text) blobs.push(result.text);
    if (typeof result.output === "string" && result.output) blobs.push(result.output);
    if (typeof result.stdout === "string" && result.stdout) blobs.push(result.stdout);
  }
  return blobs;
}

export function normalizePrState(raw: unknown, isDraft?: boolean): RightPanelPullRequestSummary["state"] {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (s === "merged") return "merged";
  if (s === "closed") return "closed";
  if (isDraft === true || s === "draft") return "draft";
  return s === "open" ? "open" : undefined;
}

function isRepoSlugTitle(title: string | undefined, repo: string): boolean {
  return !title || title.trim().toLowerCase() === repo.trim().toLowerCase();
}

interface PrEventEntry {
  pr: RightPanelPullRequestSummary;
  fallbackRepo?: string;
}

interface PrScanCache {
  consumed: number;
  firstSeen: AgentEvent | undefined;
  lastSeen: AgentEvent | undefined;
  usageReplacementVersion: number;
  /** `gh pr create` metadata indexed by callId so its tool result gets the exact PR title and draft flag. */
  prCreateHints: Map<string, { title?: string; draft: boolean }>;
  /** Reduced event-only PR entries in order of first appearance. */
  eventPrs: Map<string, PrEventEntry>;
  /** Pre-sorted event-only PRs, invalidated only when an event introduces or updates a PR. */
  sortedEventOnly: RightPanelPullRequestSummary[] | null;
}

const prScanCache = new WeakMap<readonly AgentEvent[], PrScanCache>();

function upsertPrSummary(
  byKey: Map<string, RightPanelPullRequestSummary>,
  pr: RightPanelPullRequestSummary,
  fallbackRepo?: string,
): void {
  const key = pr.url ? prIdentity(pr.url) : `#${pr.number}`;
  const existing = byKey.get(key);
  if (!existing) {
    byKey.set(key, pr);
    return;
  }
  if (!existing.title || (fallbackRepo && isRepoSlugTitle(existing.title, fallbackRepo))) {
    existing.title = pr.title;
  }
  if (pr.state && existing.state !== "merged") existing.state = pr.state;
  if (pr.source === "created" && existing.source !== "linked") existing.source = "created";
}

function upsertPrEventEntry(
  eventPrs: Map<string, PrEventEntry>,
  pr: RightPanelPullRequestSummary,
  fallbackRepo?: string,
): boolean {
  const key = pr.url ? prIdentity(pr.url) : `#${pr.number}`;
  const existing = eventPrs.get(key);
  if (!existing) {
    eventPrs.set(key, { pr, fallbackRepo });
    return true;
  }
  let changed = false;
  if (!existing.fallbackRepo && fallbackRepo) existing.fallbackRepo = fallbackRepo;
  if (!existing.pr.title || (fallbackRepo && isRepoSlugTitle(existing.pr.title, fallbackRepo))) {
    if (existing.pr.title !== pr.title) {
      existing.pr.title = pr.title;
      changed = true;
    }
  }
  if (pr.state && existing.pr.state !== "merged" && existing.pr.state !== pr.state) {
    existing.pr.state = pr.state;
    changed = true;
  }
  if (pr.source === "created" && existing.pr.source !== "linked" && existing.pr.source !== "created") {
    existing.pr.source = "created";
    changed = true;
  }
  return changed;
}

function isWordCharCode(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  );
}

function scanPrEvent(
  event: AgentEvent,
  prCreateHints: Map<string, { title?: string; draft: boolean }>,
  eventPrs: Map<string, PrEventEntry>,
): boolean {
  const payload = event.payload as Record<string, unknown> | undefined;
  if (!payload) return false;

  if (payload.type === "tool_call_started" && typeof payload.callId === "string") {
    const cmd = shellCommandInput(payload.input);
    if (PR_CREATE_CMD_RE.test(cmd)) {
      const titleMatch = cmd.match(PR_CREATE_TITLE_RE);
      const title = (titleMatch?.[1] ?? titleMatch?.[2])?.trim();
      const draft = PR_CREATE_DRAFT_RE.test(cmd);
      prCreateHints.set(payload.callId, { title, draft });
    }
  }

  const callHint =
    payload.type === "tool_call_completed" && typeof payload.callId === "string"
      ? prCreateHints.get(payload.callId)
      : undefined;

  let changed = false;
  const blobs = extractEventTextBlobs(payload);
  for (const blob of blobs) {
    if (!blob.includes("/pull/") || !blob.includes("https://github.com/")) continue;
    for (const row of prJsonRows(blob)) {
      if (typeof row.url !== "string") continue;
      const parts = PR_URL_SINGLE_RE.exec(row.url);
      if (!parts) continue;
      const [url, repo, number] = parts;
      if (upsertPrEventEntry(eventPrs, {
        number: Number(number),
        title: typeof row.title === "string" && row.title.trim() ? row.title.trim() : repo,
        url,
        state: normalizePrState(row.state, row.isDraft === true),
        source: "mentioned",
      }, repo)) {
        changed = true;
      }
    }

    // Collect PR URL matches first so we scan #N status/title hints once per blob in O(|blob|)
    // instead of compiling dynamic regular expressions and rescanning the full blob per URL.
    let urlMatches: Array<{ url: string; repo: string; number: number; numStr: string; index: number }> | null = null;
    let targetNumbers: Set<string> | null = null;
    for (const match of blob.matchAll(PR_URL_RE)) {
      const number = Number(match[2]);
      if (!Number.isFinite(number)) continue;
      const numStr = String(number);
      (urlMatches ??= []).push({
        url: match[0],
        repo: match[1],
        number,
        numStr,
        index: match.index,
      });
      (targetNumbers ??= new Set()).add(numStr);
    }
    if (!urlMatches || !targetNumbers) continue;

    const needInlineTitle = !callHint?.title;
    const blobHasDraftWord = PR_DRAFT_WORD_RE.test(blob);
    const blobGlobalDraft =
      callHint?.draft === true ||
      (blobHasDraftWord && (PR_CREATING_DRAFT_RE.test(blob) || PR_STATUS_DRAFT_RE.test(blob)));

    const mergedNums = new Set<string>();
    const closedNums = new Set<string>();
    const draftNums = new Set<string>();
    const inlineTitles = new Map<string, string>();

    if (blob.includes("#")) {
      PR_HASH_NUM_RE.lastIndex = 0;
      let hashMatch: RegExpExecArray | null;
      while ((hashMatch = PR_HASH_NUM_RE.exec(blob)) !== null) {
        const numStr = hashMatch[1];
        if (!targetNumbers.has(numStr)) continue;
        const afterNum = hashMatch.index + hashMatch[0].length;

        if (needInlineTitle && !inlineTitles.has(numStr)) {
          PR_INLINE_TITLE_TAIL_RE.lastIndex = afterNum;
          const titleMatch = PR_INLINE_TITLE_TAIL_RE.exec(blob);
          if (titleMatch) {
            inlineTitles.set(numStr, titleMatch[1].trim());
          }
        }

        const atWordBoundary = afterNum >= blob.length || !isWordCharCode(blob.charCodeAt(afterNum));
        if (atWordBoundary && (!mergedNums.has(numStr) || !closedNums.has(numStr))) {
          const tail = blob.slice(afterNum, afterNum + 87);
          if (!mergedNums.has(numStr) && PR_MERGED_TAIL_RE.test(tail)) {
            mergedNums.add(numStr);
          }
          if (!closedNums.has(numStr) && PR_CLOSED_TAIL_RE.test(tail)) {
            closedNums.add(numStr);
          }
        }

        if (blobHasDraftWord && !blobGlobalDraft && !draftNums.has(numStr)) {
          // Include the trailing digit before `afterNum` so `\bdraft\b` cannot false-match `#42draft`.
          const draftTail = blob.slice(afterNum - 1, afterNum + 86);
          if (PR_DRAFT_TAIL_RE.test(draftTail)) {
            draftNums.add(numStr);
          }
        }
      }
    }

    if (blobHasDraftWord && !blobGlobalDraft) {
      PR_DRAFT_NUM_RE.lastIndex = 0;
      let draftMatch: RegExpExecArray | null;
      while ((draftMatch = PR_DRAFT_NUM_RE.exec(blob)) !== null) {
        const numStr = draftMatch[1];
        if (targetNumbers.has(numStr)) draftNums.add(numStr);
      }
    }

    for (const item of urlMatches) {
      const before = blob.slice(Math.max(0, item.index - 80), item.index);
      const actionMatch = PR_ACTION_BEFORE_RE.exec(before);
      const action = actionMatch && actionMatch[2] === item.numStr ? actionMatch[1].toLowerCase() : undefined;
      const mergedHint = action === "merged" || mergedNums.has(item.numStr);
      const closedHint = action === "closed" || closedNums.has(item.numStr);
      const draftHint =
        !mergedHint &&
        !closedHint &&
        (blobGlobalDraft || draftNums.has(item.numStr));
      const title = callHint?.title || inlineTitles.get(item.numStr) || item.repo;
      if (upsertPrEventEntry(eventPrs, {
        number: item.number,
        title,
        url: item.url,
        state: mergedHint ? "merged" : closedHint ? "closed" : draftHint ? "draft" : undefined,
        source: callHint ? "created" : "mentioned",
      }, item.repo)) {
        changed = true;
      }
    }
  }
  return changed;
}

function getIncrementalPrCache(events: readonly AgentEvent[]): PrScanCache {
  let cache = prScanCache.get(events);
  if (cache) {
    const check = isAppendOnlyContinuation(
      events,
      cache.consumed,
      cache.firstSeen,
      cache.lastSeen,
      cache.usageReplacementVersion,
    );
    if (check.ok) {
      cache.usageReplacementVersion = check.usageReplacementVersion;
      if (cache.consumed > 0) {
        cache.firstSeen = events[0];
        cache.lastSeen = events[cache.consumed - 1];
      }
    } else {
      cache = undefined;
    }
  }
  if (!cache) {
    const init = isAppendOnlyContinuation(events, 0, undefined, undefined, 0);
    cache = {
      consumed: 0,
      firstSeen: undefined,
      lastSeen: undefined,
      usageReplacementVersion: init.usageReplacementVersion,
      prCreateHints: new Map(),
      eventPrs: new Map(),
      sortedEventOnly: null,
    };
    prScanCache.set(events, cache);
  }
  let changed = false;
  for (let i = cache.consumed; i < events.length; i++) {
    if (scanPrEvent(events[i], cache.prCreateHints, cache.eventPrs)) changed = true;
  }
  cache.consumed = events.length;
  cache.firstSeen = events[0];
  cache.lastSeen = events[events.length - 1];
  if (changed) cache.sortedEventOnly = null;
  return cache;
}

/**
 * Extract Pull Requests from GitHub session associations plus any GitHub PR URLs
 * created or referenced in conversation events (including `turn_completed.finalText`,
 * `tool_call_completed.result.text`, `gh pr create`, and `gh pr list --json`).
 */
export function extractOverviewPullRequests(
  events: readonly AgentEvent[],
  linkedPrs: readonly RightPanelPullRequestSummary[],
): RightPanelPullRequestSummary[] {
  if (events.length === 0) {
    prScanCache.delete(events);
    if (linkedPrs.length === 0) return [];
    const byKey = new Map<string, RightPanelPullRequestSummary>();
    for (const pr of linkedPrs) upsertPrSummary(byKey, { ...pr, source: "linked" });
    return [...byKey.values()].sort((a, b) => Number(a.source === "mentioned") - Number(b.source === "mentioned"));
  }

  const cache = getIncrementalPrCache(events);
  if (linkedPrs.length === 0) {
    if (cache.eventPrs.size === 0) return [];
    if (!cache.sortedEventOnly) {
      cache.sortedEventOnly = [...cache.eventPrs.values()]
        .map((entry) => entry.pr)
        .sort((a, b) => Number(a.source === "mentioned") - Number(b.source === "mentioned"));
    }
    return cache.sortedEventOnly.map((pr) => ({ ...pr }));
  }

  const byKey = new Map<string, RightPanelPullRequestSummary>();
  for (const pr of linkedPrs) upsertPrSummary(byKey, { ...pr, source: "linked" });
  for (const entry of cache.eventPrs.values()) upsertPrSummary(byKey, { ...entry.pr }, entry.fallbackRepo);
  return [...byKey.values()].sort((a, b) => Number(a.source === "mentioned") - Number(b.source === "mentioned"));
}

const EMPTY_SUBAGENTS: readonly RightPanelSubagentSummary[] = [];
const turnSubagentsCache = new WeakMap<Turn, readonly RightPanelSubagentSummary[]>();

function subagentsOfTurn(turn: Turn): readonly RightPanelSubagentSummary[] {
  const cached = turnSubagentsCache.get(turn);
  if (cached) return cached;
  let found: RightPanelSubagentSummary[] | null = null;
  for (const call of iterWorkToolCalls(turn.work)) {
    const tool = normalizeToolName(call.name);
    if (!SUBAGENT_TOOL_NAMES.has(tool)) continue;
    const input = (call.input && typeof call.input === "object"
      ? call.input
      : {}) as Record<string, unknown>;
    const role =
      (typeof input.Role === "string" && input.Role.trim()) ||
      (typeof input.description === "string" && input.description.trim()) ||
      (typeof input.subagent_type === "string" && input.subagent_type.trim()) ||
      (typeof input.TypeName === "string" && input.TypeName.trim()) ||
      "Subagent";
    const id = `call:${call.callId}`;
    const isRunning = !call.result && !call.abandoned;
    const state: RightPanelSubagentSummary["state"] = isRunning
      ? "working"
      : call.result?.isError
        ? "blocked"
        : "done";
    (found ??= []).push({ id, name: role, state });
  }
  const result = found ?? EMPTY_SUBAGENTS;
  turnSubagentsCache.set(turn, result);
  return result;
}

/**
 * Extract Subagents from active swarm workers, opened subagent tabs, and any
 * subagent/task tool invocations recorded in conversation events.
 */
export function extractOverviewSubagents(
  events: readonly AgentEvent[],
  swarmWorkers: readonly SwarmWorker[],
  precomputedTranscript?: Transcript,
): RightPanelSubagentSummary[] {
  const list: RightPanelSubagentSummary[] = [];
  const seen = new Set<string>();

  for (const worker of swarmWorkers) {
    const key = `swarm:${worker.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    list.push({
      id: worker.id || key,
      name: worker.name,
      role: worker.role,
      state: worker.state,
      worker,
    });
  }

  if (events.length > 0) {
    const transcript = precomputedTranscript ?? getOverviewTranscript(events);
    if (transcript) {
      for (const turn of transcript.turns) {
        const items = subagentsOfTurn(turn);
        if (items === EMPTY_SUBAGENTS) continue;
        for (const item of items) {
          if (seen.has(item.id)) continue;
          seen.add(item.id);
          list.push({ ...item });
        }
      }
    }
  }

  return list;
}

function formatScheduleLabel(input: Record<string, unknown>, cronExpr: string | null, durationSecs: number | null): string {
  const prompt =
    (typeof input.Prompt === "string" && input.Prompt.trim()) ||
    (typeof input.prompt === "string" && input.prompt.trim()) ||
    "";
  let base = "Scheduled watcher";
  if (prompt) {
    const firstLine = prompt.split("\n")[0].trim();
    const colonIdx = firstLine.indexOf(":");
    if (colonIdx > 2 && colonIdx <= 44) {
      base = firstLine.slice(0, colonIdx).trim();
    } else {
      const sentence = firstLine.split(/[.!?](?:\s|$)/)[0].trim();
      base = sentence.length > 56 ? `${sentence.slice(0, 55).trimEnd()}…` : sentence;
    }
  }
  if (cronExpr) return `${base} (${cronExpr})`;
  if (durationSecs != null && durationSecs > 0) return `${base} (${durationSecs}s)`;
  return base;
}

interface ParsedTaskCancelled {
  rawId: string;
  strippedId: string;
  output?: string;
}

type ParsedTaskAbout =
  | { kind: "kill"; taskId: string }
  | { kind: "output_replace"; taskId: string; text: string }
  | { kind: "output_append"; taskId: string; text: string };

type ParsedTaskStart =
  | {
      kind: "schedule";
      id: string;
      callId: string;
      matchedTaskId: string | null;
      label: string;
      isFailed: boolean;
      activeIfNotKilled: boolean;
    }
  | {
      kind: "shell";
      id: string;
      callId: string;
      matchedTaskId: string | null;
      label: string;
      labelKey: string;
      commandRaw: string;
      commandKey: string | null;
      cwdRaw?: string;
      outputFile?: string;
      defaultOutput?: string;
      isFailed: boolean;
      activeIfNotKilled: boolean;
    };

/**
 * Extract Background Tasks from a built Transcript + live terminal panes:
 * covers terminal shells, daemon/background shell commands (`execute`,
 * `run_command`, `Bash`), and scheduled/cron watchers (`schedule`, `Run schedule`,
 * `CronCreate`), respecting later `manage_task(kill)` / `CronDelete` calls.
 */
interface TaskWork {
  cancelled: ParsedTaskCancelled[];
  /** Calls that stop a task or read its output. */
  about: ParsedTaskAbout[];
  /** Calls that start one: a schedule, or a shell command left running. */
  starts: ParsedTaskStart[];
}

const EMPTY_TASK_WORK: TaskWork = { cancelled: [], about: [], starts: [] };

const inputOf = (call: ToolCall) => (call.input && typeof call.input === "object" ? call.input : {}) as Record<string, unknown>;

const structuredTaskId = (call: ToolCall): string | null => {
  const s = call.result?.structured && typeof call.result.structured === "object" ? (call.result.structured as Record<string, unknown>) : null;
  return (typeof s?.backgroundTaskId === "string" && s.backgroundTaskId.trim()) || (typeof s?.taskId === "string" && s.taskId.trim()) || null;
};

const cronOf = (input: Record<string, unknown>) =>
  (typeof input.CronExpression === "string" && input.CronExpression.trim()) ||
  (typeof input.cronExpression === "string" && input.cronExpression.trim()) ||
  (typeof input.cron === "string" && input.cron.trim()) ||
  null;

const durationOf = (input: Record<string, unknown>) =>
  typeof input.DurationSeconds === "number" ? input.DurationSeconds : typeof input.durationSeconds === "number" ? input.durationSeconds : null;

const isDaemonCall = (input: Record<string, unknown>) => input.IsDaemon === true || input.isDaemon === true;

const schedules = (toolLower: string, input: Record<string, unknown>) =>
  toolLower === "schedule" || toolLower === "croncreate" || Boolean(cronOf(input)) || durationOf(input) != null;

/** A call's tool is about a background task by its name alone. */
const ABOUT_TASKS = new Set(["taskstop", "killshell", "killbash", "crondelete", "delete_schedule", "bashoutput", "taskoutput"]);

/**
 * The few calls of a turn that have to do with background tasks, pre-parsed
 * once per immutable `Turn` (`TranscriptReducer`). A long chat has thousands
 * of tool calls that never touch background tasks, and this runs again with
 * every committed event of a running turn.
 */
const taskWork = new WeakMap<Turn, TaskWork>();

function taskWorkOf(turn: Turn): TaskWork {
  const known = taskWork.get(turn);
  if (known) return known;
  let cancelled: ParsedTaskCancelled[] | null = null;
  let about: ParsedTaskAbout[] | null = null;
  let starts: ParsedTaskStart[] | null = null;

  for (const item of turn.work) {
    if (item.kind !== "background_task_cancelled") continue;
    const rawId = item.taskId.trim();
    if (!rawId) continue;
    const strippedId = rawId.startsWith("cmd:") ? rawId.slice(4) : rawId;
    const output = item.output?.trim() || undefined;
    (cancelled ??= []).push({ rawId, strippedId, output });
  }

  for (const call of iterWorkToolCalls(turn.work)) {
    const tool = normalizeToolName(call.name);
    const toolLower = tool.toLowerCase();
    const input = inputOf(call);

    if (ABOUT_TASKS.has(toolLower) || toolLower.includes("manage_task")) {
      if (toolLower.includes("manage_task")) {
        const action = String(input.Action ?? input.action ?? "").toLowerCase();
        const taskId = String(input.TaskId ?? input.taskId ?? "").trim();
        if (action === "kill" && taskId) {
          (about ??= []).push({ kind: "kill", taskId });
        } else if (action === "status" && taskId && call.result?.text) {
          const text = call.result.text.trim();
          if (text) (about ??= []).push({ kind: "output_replace", taskId, text });
        }
      } else if (toolLower === "taskstop" || toolLower === "killshell" || toolLower === "killbash") {
        const taskId = String(input.task_id ?? input.shell_id ?? input.id ?? "").trim();
        if (taskId) (about ??= []).push({ kind: "kill", taskId });
      } else if (toolLower === "crondelete" || toolLower === "delete_schedule") {
        const id = String(input.id ?? input.jobId ?? input.TaskId ?? "").trim();
        if (id) (about ??= []).push({ kind: "kill", taskId: id });
      } else if (toolLower === "bashoutput" || toolLower === "taskoutput") {
        const taskId = String(input.task_id ?? input.bash_id ?? input.shell_id ?? input.id ?? "").trim();
        if (taskId && call.result?.text) {
          const text = call.result.text.trim();
          if (text) (about ??= []).push({ kind: "output_append", taskId, text });
        }
      }
    }

    if (schedules(toolLower, input)) {
      const resultText = call.result?.text ?? "";
      const matchedTaskId = resultText.match(TASK_ID_RE)?.[1]?.trim() ?? null;
      const isDaemon = isDaemonCall(input);
      const isRunningCall = !call.result && !call.abandoned;
      const isFailed = Boolean(call.result?.isError || hasNonZeroExit(call.result, resultText));
      const cronExpr = cronOf(input);
      const durationSecs = durationOf(input);
      (starts ??= []).push({
        kind: "schedule",
        id: matchedTaskId ?? `sched:${call.callId}`,
        callId: call.callId,
        matchedTaskId,
        label: formatScheduleLabel(input, cronExpr, durationSecs),
        isFailed,
        activeIfNotKilled: Boolean(isDaemon || Boolean(cronExpr) || isRunningCall),
      });
    } else if (SHELL_TOOL_NAMES.has(tool) || SHELL_TOOL_NAMES.has(toolLower)) {
      const isDaemon = isDaemonCall(input);
      const structuredBgId = structuredTaskId(call);
      const explicitBg = isDaemon || input.run_in_background === true || input.background === true || Boolean(structuredBgId);
      const report = backgroundTaskReport(call);
      if (!explicitBg && !report) continue;

      const resultText = call.result?.text ?? "";
      const matchedTaskId = resultText.match(TASK_ID_RE)?.[1]?.trim() ?? null;
      const isRunningCall = !call.result && !call.abandoned;
      const isFailed = Boolean(call.result?.isError || hasNonZeroExit(call.result, resultText));
      const spawnedBg = Boolean(report || structuredBgId);
      const id = structuredBgId ?? matchedTaskId ?? `cmd:${call.callId}`;
      const commandRaw =
        (typeof input.CommandLine === "string" && input.CommandLine.trim()) ||
        (typeof input.command === "string" && input.command.trim()) ||
        "";
      const cwdRaw =
        (typeof input.cwd === "string" && input.cwd.trim()) ||
        (typeof input.Cwd === "string" && input.Cwd.trim()) ||
        (typeof input.workdir === "string" && input.workdir.trim()) ||
        undefined;
      const outputFile = extractOutputFilePath(call.result, resultText);
      const defaultOutput = meaningfulTaskOutput(resultText);
      const label =
        (typeof input.toolSummary === "string" && input.toolSummary.trim()) ||
        (typeof input.description === "string" && input.description.trim()) ||
        commandRaw ||
        report?.label ||
        "Background command";
      (starts ??= []).push({
        kind: "shell",
        id,
        callId: call.callId,
        matchedTaskId,
        label,
        labelKey: label.toLowerCase(),
        commandRaw,
        commandKey: commandRaw ? commandRaw.toLowerCase() : null,
        cwdRaw,
        outputFile,
        defaultOutput,
        isFailed,
        activeIfNotKilled: Boolean(isDaemon || spawnedBg || isRunningCall),
      });
    }
  }

  const found: TaskWork =
    cancelled || about || starts
      ? { cancelled: cancelled ?? [], about: about ?? [], starts: starts ?? [] }
      : EMPTY_TASK_WORK;
  taskWork.set(turn, found);
  return found;
}

export function extractBackgroundTasksFromTranscript(
  transcript: Pick<Transcript, "turns"> & { tasks?: Transcript["tasks"] },
  terminalTasks: readonly RightPanelBackgroundTask[],
): RightPanelBackgroundTask[] {
  const list: RightPanelBackgroundTask[] = [];
  const byId = new Map<string, RightPanelBackgroundTask>();
  const seen = new Set<string>();
  const killedTaskIds = new Set<string>();
  const polledOutputs = new Map<string, string>();
  const shellMeta = new Map<string, { labelKey: string; commandKey: string | null; fromTranscript: boolean }>();
  const liveTranscriptTaskLabels = new Set<string>();
  const nonEmptyWorks: TaskWork[] = [];

  // First pass: collect task/job IDs explicitly stopped via manage_task(kill), TaskStop, KillShell, CronDelete,
  // or a persisted UI `background_task_cancelled` event, and collect latest polled outputs.
  for (const turn of transcript.turns) {
    const work = taskWorkOf(turn);
    if (work === EMPTY_TASK_WORK) continue;
    nonEmptyWorks.push(work);
    for (const item of work.cancelled) {
      killedTaskIds.add(item.rawId);
      killedTaskIds.add(item.strippedId);
      if (item.output) {
        polledOutputs.set(item.rawId, item.output);
        polledOutputs.set(item.strippedId, item.output);
      }
    }
    for (const action of work.about) {
      if (action.kind === "kill") {
        killedTaskIds.add(action.taskId);
      } else if (action.kind === "output_replace") {
        polledOutputs.set(action.taskId, action.text);
      } else {
        const prev = polledOutputs.get(action.taskId);
        polledOutputs.set(action.taskId, prev ? `${prev}\n${action.text}` : action.text);
      }
    }
  }

  for (const t of terminalTasks) {
    if (!t.id || seen.has(t.id) || killedTaskIds.has(t.id)) continue;
    seen.add(t.id);
    const entry: RightPanelBackgroundTask = {
      ...t,
      kind: t.kind ?? "shell",
    };
    list.push(entry);
    byId.set(entry.id, entry);
  }

  if (Array.isArray(transcript.tasks)) {
    for (const task of transcript.tasks) {
      if (!task.id || seen.has(task.id) || killedTaskIds.has(task.id) || killedTaskIds.has(`cmd:${task.id}`)) continue;
      seen.add(task.id);
      const label = task.label?.trim() || task.kind?.trim() || task.id;
      const kind =
        task.kind?.toLowerCase().includes("schedule") || task.kind?.toLowerCase().includes("cron")
          ? "schedule"
          : "shell";
      const entry: RightPanelBackgroundTask = {
        id: task.id,
        label,
        status: "running",
        kind,
      };
      if (task.command?.trim()) entry.command = task.command.trim();
      if (task.outputFile?.trim()) entry.outputFile = task.outputFile.trim();
      list.push(entry);
      byId.set(entry.id, entry);
      if (kind === "shell") {
        liveTranscriptTaskLabels.add(label.toLowerCase());
      }
    }
  }

  const supersedeFailedShellAttempts = (labelKey: string, commandKey: string | null) => {
    for (let i = list.length - 1; i >= 0; i--) {
      const entry = list[i];
      if (entry.kind !== "shell" || entry.status !== "error") continue;
      const meta = shellMeta.get(entry.id);
      if (!meta?.fromTranscript) continue;
      if (meta.labelKey === labelKey || (commandKey !== null && meta.commandKey === commandKey)) {
        list.splice(i, 1);
        byId.delete(entry.id);
        shellMeta.delete(entry.id);
      }
    }
  };

  for (const work of nonEmptyWorks) {
    for (const start of work.starts) {
      const isKilled = Boolean(start.matchedTaskId && killedTaskIds.has(start.matchedTaskId));

      if (start.kind === "schedule") {
        if (seen.has(start.id)) continue;
        seen.add(start.id);
        const scheduleKilled = isKilled || killedTaskIds.has(start.id) || killedTaskIds.has(start.callId);
        const status: RightPanelBackgroundTask["status"] = start.isFailed
          ? "error"
          : scheduleKilled
            ? "done"
            : start.activeIfNotKilled
              ? "running"
              : "done";
        const entry: RightPanelBackgroundTask = {
          id: start.id,
          label: start.label,
          status,
          kind: "schedule",
        };
        list.push(entry);
        byId.set(entry.id, entry);
        continue;
      }

      const outputText = polledOutputs.get(start.id) ?? start.defaultOutput;
      const taskKilled = isKilled || killedTaskIds.has(start.id) || killedTaskIds.has(start.callId);
      const status: RightPanelBackgroundTask["status"] = start.isFailed
        ? "error"
        : taskKilled
          ? "done"
          : start.activeIfNotKilled
            ? "running"
            : "done";

      const existing = byId.get(start.id) ?? byId.get(start.callId);
      if (existing) {
        if (!existing.command && start.commandRaw) existing.command = start.commandRaw;
        if (!existing.outputFile && start.outputFile) existing.outputFile = start.outputFile;
        if (!existing.output && outputText) existing.output = outputText;
        if (!existing.cwd && start.cwdRaw) existing.cwd = start.cwdRaw;
        if (existing.status === "running" || status === "running") {
          supersedeFailedShellAttempts(start.labelKey, start.commandKey);
        }
        continue;
      }
      seen.add(start.id);
      if (status === "running") {
        supersedeFailedShellAttempts(start.labelKey, start.commandKey);
      }
      const taskEntry: RightPanelBackgroundTask = { id: start.id, label: start.label, status, kind: "shell" };
      if (start.commandRaw) taskEntry.command = start.commandRaw;
      if (start.outputFile) taskEntry.outputFile = start.outputFile;
      if (outputText) taskEntry.output = outputText;
      if (start.cwdRaw) taskEntry.cwd = start.cwdRaw;
      list.push(taskEntry);
      byId.set(taskEntry.id, taskEntry);
      shellMeta.set(start.id, { labelKey: start.labelKey, commandKey: start.commandKey, fromTranscript: true });
    }
  }

  for (const entry of list) {
    if (!entry.output && polledOutputs.has(entry.id)) {
      entry.output = polledOutputs.get(entry.id);
    }
  }

  for (const labelKey of liveTranscriptTaskLabels) {
    supersedeFailedShellAttempts(labelKey, null);
  }

  // Running tasks first, preserving recency within each status group.
  return list.sort((a, b) => {
    const rank = (s: RightPanelBackgroundTask["status"]) => (s === "running" ? 0 : s === "error" ? 1 : 2);
    return rank(a.status) - rank(b.status);
  });
}

/**
 * Extract Background Tasks from live terminal panes plus background/daemon shell
 * commands and scheduled watchers recorded in conversation events.
 */
export function extractOverviewBackgroundTasks(
  events: readonly AgentEvent[],
  terminalTasks: readonly RightPanelBackgroundTask[],
  precomputedTranscript?: Transcript,
): RightPanelBackgroundTask[] {
  if (events.length === 0) {
    return terminalTasks.map((t) => ({ ...t, kind: t.kind ?? "shell" }));
  }
  const transcript = precomputedTranscript ?? getOverviewTranscript(events)!;
  return extractBackgroundTasksFromTranscript(transcript, terminalTasks);
}

interface GoalEventsCache {
  consumed: number;
  firstSeen: AgentEvent | undefined;
  lastSeen: AgentEvent | undefined;
  usageReplacementVersion: number;
  goals: RightPanelGoalSummary[];
  seenTitles: Set<string>;
}

const goalEventsCache = new WeakMap<readonly AgentEvent[], GoalEventsCache>();
const turnStepsCache = new WeakMap<Turn, RunningStepItem[] | null>();

function stepsOfTurn(turn: Turn): RunningStepItem[] | null {
  const cached = turnStepsCache.get(turn);
  if (cached !== undefined) return cached;
  const items = extractTurnSteps(turn.work)?.items ?? null;
  turnStepsCache.set(turn, items);
  return items;
}

function getIncrementalGoalEvents(events: readonly AgentEvent[]): GoalEventsCache {
  let cache = goalEventsCache.get(events);
  if (cache) {
    const check = isAppendOnlyContinuation(
      events,
      cache.consumed,
      cache.firstSeen,
      cache.lastSeen,
      cache.usageReplacementVersion,
    );
    if (check.ok) {
      cache.usageReplacementVersion = check.usageReplacementVersion;
      if (cache.consumed > 0) {
        cache.firstSeen = events[0];
        cache.lastSeen = events[cache.consumed - 1];
      }
    } else {
      cache = undefined;
    }
  }
  if (!cache) {
    const init = isAppendOnlyContinuation(events, 0, undefined, undefined, 0);
    cache = {
      consumed: 0,
      firstSeen: undefined,
      lastSeen: undefined,
      usageReplacementVersion: init.usageReplacementVersion,
      goals: [],
      seenTitles: new Set(),
    };
    goalEventsCache.set(events, cache);
  }
  for (let i = cache.consumed; i < events.length; i++) {
    const event = events[i];
    if (event.payload.type === "goal_updated") {
      const objective = event.payload.goal.objective.trim();
      if (objective && !cache.seenTitles.has(objective.toLowerCase())) {
        cache.seenTitles.add(objective.toLowerCase());
        const status: RightPanelGoalSummary["status"] =
          event.payload.goal.status === "complete"
            ? "done"
            : event.payload.goal.status === "blocked" ||
                event.payload.goal.status === "budgetLimited" ||
                event.payload.goal.status === "usageLimited"
              ? "failed"
              : event.payload.goal.status === "paused"
                ? "pending"
                : "in_progress";
        cache.goals.push({ id: `goal:${event.id}`, title: objective, status });
      }
      continue;
    }
    if (event.payload.type !== "user_message" || typeof event.payload.text !== "string") continue;
    const match = event.payload.text.trim().match(/^\/goal\s+(.+)/i);
    if (!match) continue;
    const title = match[1].trim().split("\n")[0].slice(0, 120);
    if (!title || cache.seenTitles.has(title.toLowerCase())) continue;
    cache.seenTitles.add(title.toLowerCase());
    cache.goals.push({ id: `goal-msg:${event.id}`, title, status: "in_progress" });
  }
  cache.consumed = events.length;
  cache.firstSeen = events[0];
  cache.lastSeen = events[events.length - 1];
  return cache;
}

/**
 * Extract Goals from `/goal` prompts and the latest live checklist/plan steps
 * using the same snapshots and task updates as the chat card.
 */
export function extractOverviewGoals(
  events: readonly AgentEvent[],
  precomputedTranscript?: Transcript,
): RightPanelGoalSummary[] {
  if (events.length === 0) {
    goalEventsCache.delete(events);
    return [];
  }

  const cache = getIncrementalGoalEvents(events);
  const transcript = precomputedTranscript ?? getOverviewTranscript(events);
  let latestSteps: RunningStepItem[] | null = null;
  if (transcript) {
    for (let i = transcript.turns.length - 1; i >= 0; i--) {
      const items = stepsOfTurn(transcript.turns[i]);
      if (items) {
        latestSteps = items;
        break;
      }
    }
  }

  if (!latestSteps) {
    return cache.goals.map((goal) => ({ ...goal }));
  }

  const goals = cache.goals.map((goal) => ({ ...goal }));
  const seenTitles = new Set(cache.seenTitles);
  for (let i = 0; i < latestSteps.length; i++) {
    const step = latestSteps[i];
    const key = step.title.toLowerCase();
    if (seenTitles.has(key)) continue;
    seenTitles.add(key);
    goals.push({
      id: `step:${i}:${step.title}`,
      title: step.title,
      status: step.status,
    });
  }

  return goals;
}

const EMPTY_ARTIFACTS: readonly RightPanelArtifactSummary[] = [];
const turnArtifactsCache = new WeakMap<Turn, readonly RightPanelArtifactSummary[]>();

function artifactsOfTurn(turn: Turn): readonly RightPanelArtifactSummary[] {
  const cached = turnArtifactsCache.get(turn);
  if (cached) return cached;
  let found: RightPanelArtifactSummary[] | null = null;
  for (const call of iterWorkToolCalls(turn.work)) {
    const tool = normalizeToolName(call.name);
    if (!ARTIFACT_WRITE_TOOLS.has(tool)) continue;
    const input = (call.input && typeof call.input === "object"
      ? call.input
      : {}) as Record<string, unknown>;
    const path =
      (typeof input.Path === "string" && input.Path.trim()) ||
      (typeof input.file_path === "string" && input.file_path.trim()) ||
      "";
    const hasArtifactMeta = Boolean(input.ArtifactMetadata);
    if (!path || (!hasArtifactMeta && !/\/artifacts?\//i.test(path))) continue;
    const key = `file:${path}`;
    const lower = path.toLowerCase();
    const kind: RightPanelArtifactSummary["kind"] = lower.endsWith(".html")
      ? "html"
      : lower.endsWith(".pdf")
        ? "pdf"
        : /\.(png|jpe?g|gif|webp|svg)$/i.test(lower)
          ? "image"
          : "markdown";
    (found ??= []).push({
      id: key,
      title: humanizeLabel(path),
      kind,
      path,
    });
  }
  const result = found ?? EMPTY_ARTIFACTS;
  turnArtifactsCache.set(turn, result);
  return result;
}

/**
 * Extract Artifacts from local session artifacts (`useLocalArtifacts`) plus any
 * artifact files created via `write_file` with `ArtifactMetadata`.
 */
export function extractOverviewArtifacts(
  events: readonly AgentEvent[],
  localArtifacts: readonly LocalArtifactRecord[] = [],
  precomputedTranscript?: Transcript,
): RightPanelArtifactSummary[] {
  const list: RightPanelArtifactSummary[] = [];
  const seen = new Set<string>();

  for (const record of Array.isArray(localArtifacts) ? localArtifacts : []) {
    const key = `local:${record.slug}`;
    if (seen.has(key)) continue;
    seen.add(key);
    list.push({
      id: key,
      title: record.title || humanizeLabel(record.slug),
      kind: record.kind,
      slug: record.slug,
      version: record.latestVersion,
    });
  }

  if (events.length > 0) {
    const transcript = precomputedTranscript ?? getOverviewTranscript(events);
    if (transcript) {
      for (const turn of transcript.turns) {
        const items = artifactsOfTurn(turn);
        if (items === EMPTY_ARTIFACTS) continue;
        for (const item of items) {
          if (seen.has(item.id)) continue;
          seen.add(item.id);
          list.push({ ...item });
        }
      }
    }
  }

  return list;
}

interface UploadsCache {
  consumed: number;
  firstSeen: AgentEvent | undefined;
  lastSeen: AgentEvent | undefined;
  usageReplacementVersion: number;
  /** Oldest-to-newest deduped map so reversing yields the exact newest-first order. */
  byKeyOldestFirst: Map<string, RightPanelUploadSummary>;
  cachedNewestFirst: RightPanelUploadSummary[] | null;
}

const uploadsCache = new WeakMap<readonly AgentEvent[], UploadsCache>();

function scanUploadsEvent(
  event: AgentEvent,
  byKeyOldestFirst: Map<string, RightPanelUploadSummary>,
): boolean {
  const payload = event.payload as Record<string, unknown> | undefined;
  if (payload?.type !== "user_message") return false;
  let changed = false;

  // Backward scanning visits images (last->first) then files (last->first);
  // inserting files (first->last) then images (first->last) with delete+set
  // yields the exact same deduplicated order once reversed.
  if (Array.isArray(payload.files)) {
    for (let j = 0; j < payload.files.length; j++) {
      const file = payload.files[j] as { path?: string; name?: string; mediaType?: string } | undefined;
      if (!file) continue;
      const rawRef = file.name || file.path || "";
      if (!rawRef) continue;
      const key = `file:${file.path || rawRef}`;
      const isImage = Boolean(
        file.mediaType?.startsWith("image/") || /\.(png|jpe?g|gif|webp|svg)$/i.test(rawRef),
      );
      byKeyOldestFirst.delete(key);
      byKeyOldestFirst.set(key, {
        id: key,
        label: humanizeLabel(rawRef),
        rawName: rawRef,
        kind: isImage ? "image" : "file",
        path: file.path,
      });
      changed = true;
    }
  }

  if (Array.isArray(payload.images)) {
    for (let j = 0; j < payload.images.length; j++) {
      const img = payload.images[j] as { url?: string; path?: string; name?: string } | undefined;
      if (!img) continue;
      const rawRef = img.name || img.path || img.url || "";
      if (!rawRef) continue;
      const key = `img:${img.path || img.url || rawRef}`;
      byKeyOldestFirst.delete(key);
      byKeyOldestFirst.set(key, {
        id: key,
        label: humanizeLabel(rawRef),
        rawName: rawRef,
        kind: "image",
        path: img.path || img.url,
      });
      changed = true;
    }
  }

  return changed;
}

/**
 * Extract user Uploads (attached images and files) from `user_message` events,
 * newest first.
 */
export function extractOverviewUploads(events: readonly AgentEvent[]): RightPanelUploadSummary[] {
  if (events.length === 0) {
    uploadsCache.delete(events);
    return [];
  }

  let cache = uploadsCache.get(events);
  if (cache) {
    const check = isAppendOnlyContinuation(
      events,
      cache.consumed,
      cache.firstSeen,
      cache.lastSeen,
      cache.usageReplacementVersion,
    );
    if (check.ok) {
      cache.usageReplacementVersion = check.usageReplacementVersion;
      if (cache.consumed > 0) {
        cache.firstSeen = events[0];
        cache.lastSeen = events[cache.consumed - 1];
      }
    } else {
      cache = undefined;
    }
  }
  if (!cache) {
    const init = isAppendOnlyContinuation(events, 0, undefined, undefined, 0);
    cache = {
      consumed: 0,
      firstSeen: undefined,
      lastSeen: undefined,
      usageReplacementVersion: init.usageReplacementVersion,
      byKeyOldestFirst: new Map(),
      cachedNewestFirst: null,
    };
    uploadsCache.set(events, cache);
  }

  let changed = false;
  for (let i = cache.consumed; i < events.length; i++) {
    if (scanUploadsEvent(events[i], cache.byKeyOldestFirst)) changed = true;
  }
  cache.consumed = events.length;
  cache.firstSeen = events[0];
  cache.lastSeen = events[events.length - 1];
  if (changed) cache.cachedNewestFirst = null;

  if (cache.byKeyOldestFirst.size === 0) return [];
  if (!cache.cachedNewestFirst) {
    cache.cachedNewestFirst = [...cache.byKeyOldestFirst.values()].reverse();
  }
  return cache.cachedNewestFirst.map((item) => ({ ...item }));
}
