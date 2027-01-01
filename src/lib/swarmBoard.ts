/**
 * Swarm Board & Hive `@mention` state model, selectors, and reducers (PRO-616).
 *
 * Pure TypeScript module powering `SwarmBoardView`:
 * - Worker roster metadata (model, live state, owned slice, Phase 1 fleet machine target)
 * - Chronological hive message board with `@mention` extraction and `#seq` reference parsing
 * - Goal-based thread grouping, status/unread counters, and worker/mention search & filtering
 */

export type SwarmWorkerState = "working" | "waiting" | "blocked" | "stopped" | "done" | "killed";

export type SwarmWakeMode = "working" | "mentions" | "anything";

export type SwarmOverviewTaskState =
  | "queued"
  | "active"
  | "blocked"
  /** Waiting on the person: a decision, an approval or an answer. */
  | "needs_you"
  | "review"
  | "done"
  | "failed";

export interface SwarmOverviewGoal {
  title: string;
  line?: string;
}

export interface SwarmOverviewTaskProgress {
  done: number;
  total: number;
}

export interface SwarmOverviewTask {
  id: string;
  title: string;
  owners: string[];
  state?: SwarmOverviewTaskState;
  progress?: SwarmOverviewTaskProgress;
  note?: string;
}

export interface SwarmOverviewThread {
  id: string;
  title: string;
  goal?: string;
  tasks: string[];
}

export interface SwarmOverview {
  version: 1;
  goal?: SwarmOverviewGoal;
  tasks: SwarmOverviewTask[];
  threads: SwarmOverviewThread[];
}

export interface PublishedSwarmOverview {
  overview: SwarmOverview;
  revision: number;
  source: string;
  updatedAt: string;
}

export interface SwarmHostStats {
  adapter?: string;
  model?: string;
  modelProvider?: string;
  busy: boolean;
  toolEvents: number;
  toolFailures: number;
  errors: number | string[];
}

export type SwarmMachineKind = "local" | "auto" | "machine" | "ssh" | "cloud-vm";

/** Cross-machine execution target aligned with TerminalX Phase 1 fleet host IDs. */
export interface SwarmMachineTarget {
  kind: SwarmMachineKind;
  hostId: string;
  label?: string;
}

export interface SwarmWorker {
  id: string;
  /** Handle used in `@mentions` (e.g. `coordinator`, `p3-rpc`, `verifier`). */
  name: string;
  /** Optional provider/harness ID (e.g. `claude`, `codex`, `antigravity`). */
  agent?: string;
  model: string;
  /** Optional reasoning effort level (e.g. `low`, `medium`, `high`, `xhigh`, `max`). */
  effort?: string;
  state: SwarmWorkerState;
  ownedSlice: string;
  machineTarget: SwarmMachineTarget;
  role?: string;
  workspaceMode?: "inherit" | "share" | "branch";
  desiredModel?: string;
  appliedModel?: string;
  wakeMode?: SwarmWakeMode;
  lastReadSeq?: number;
  lastNudgedSeq?: number;
  sessionId?: string;
  tabId?: string;
  channels?: string[];
  lastActiveAt?: string;
  activeThreadId?: string;
  heldWake?: SwarmHeldWake | null;
  /** Its last word was that it could not finish (see `withLastReports`). */
  couldNotFinish?: boolean;
  /** Its plan's limit ended its turn, and it goes on by itself then (epoch milliseconds). */
  limitUntil?: number | null;
}

export type SwarmThreadStatus = "active" | "blocked" | "completed";

export interface SwarmGoalThread {
  id: string;
  title: string;
  goal?: string;
  status: SwarmThreadStatus;
  ownerWorker?: string;
  createdAt: string;
}

export interface SwarmMessage {
  seq: number;
  sender: string;
  text: string;
  createdAt: string;
  threadId?: string;
  /** Normalized lowercase handles mentioned in `text` (without leading `@`). */
  mentions?: string[];
  replyToSeq?: number;
  isDone?: boolean;
  tags?: string[];
}

export interface SwarmBoardState {
  swarmId: string;
  title: string;
  workers: SwarmWorker[];
  threads: SwarmGoalThread[];
  messages: SwarmMessage[];
  /** How many messages there are before those in `messages`: a long board is read in pieces, newest first. */
  earlierMessages?: number;
  /** Highest board sequence number already seen by the current viewer. */
  lastReadSeq: number;
  /** Structured coordinator-published overview, when present. */
  overview?: PublishedSwarmOverview | null;
  /** Live agent-host telemetry for the swarm, when present. */
  hostStats?: SwarmHostStats | null;
}

export interface SwarmBoardFilter {
  query?: string;
  /** Match messages sent by OR mentioning this worker handle. */
  worker?: string;
  /** Match messages explicitly mentioning this handle (or `@all`). */
  mention?: string;
  /** Restrict to a specific goal thread ID (`"general"` for unthreaded). */
  threadId?: string;
  onlyUnread?: boolean;
}

export interface SwarmStatusCounts {
  totalWorkers: number;
  working: number;
  waiting: number;
  blocked: number;
  stopped: number;
  done: number;
  killed: number;
  totalMessages: number;
  unreadMessages: number;
}

export interface SwarmThreadGroup {
  thread: SwarmGoalThread;
  messages: SwarmMessage[];
  participants: string[];
  unreadCount: number;
  latestSeq: number | null;
  latestAt: string | null;
}

export type MessageSegment =
  | { kind: "text"; value: string }
  | { kind: "mention"; value: string; handle: string }
  | { kind: "channel"; value: string; channel: string }
  | { kind: "seqRef"; value: string; seq: number };

export const GENERAL_THREAD_ID = "general";

const MENTION_BOUNDARY_RE = /(^|[\s(\[{:,;"'`])@([a-zA-Z0-9][a-zA-Z0-9_-]{0,31})\b/g;
const CHANNEL_MENTION_RE = /(^|[\s(\[{:,;"'`])@#([a-zA-Z0-9][a-zA-Z0-9_-]{0,31})\b/g;
const TOKEN_RE =
  /(^|[\s(\[{:,;"'`])(@#[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}\b|@[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}\b|#[1-9][0-9]*\b)/g;
/** Code says nothing about the work itself: a marker in it is only quoted. */
const CODE_RE = /```[\s\S]*?(?:```|$)|`[^`\n]*`/g;
const marker = (word: string) => {
  /** At the start of a line, after the names it is for. */
  const start = `[ \\t]*(?:@#?[\\w-]+[,:]?[ \\t]+)*(?:\\*\\*)?\\[${word}\\]`;
  /** The last thing said, before the names it is for. */
  const last = new RegExp(`(?:^|\\s)(?:\\*\\*)?\\[${word}\\](?:\\*\\*)?[.!]?(?:\\s+@#?[\\w-]+[.,]?)*\\s*$`, "i");
  // Test runners and boot logs begin lines with `[FAILED]`, and such a log in a message fails nobody's task: past the
  // first line it only counts in the small letters that agents are told to write.
  return word === "failed" ? [new RegExp(`^\\s*${start}`, "i"), new RegExp(`^${start}`, "m"), last] : [new RegExp(`^${start}`, "im"), last];
};
const MARKERS = { done: marker("done"), blocked: marker("blocked"), failed: marker("failed") };

/**
 * Why an agent stands still: no place was free, every try to wake it failed, or it was cut off when TerminalX closed,
 * after which only the person starts it again. Gone once it works.
 */
export interface SwarmHeldWake {
  since: string;
  unread: number;
  reason: "noPlace" | "undelivered" | "restart" | "signedOut";
}

/** What an agent's state is called on screen, the same on every tab. */
export function workerStateWord(state: SwarmWorkerState): string {
  switch (state) {
    case "working":
      return "Working";
    case "blocked":
      return "Held up";
    case "stopped":
    case "killed":
      return "Stopped";
    default:
      return "Ready for more";
  }
}

/** {@link workerStateWord} of an agent, and whether it gave up. */
export function workerWord(worker: Pick<SwarmWorker, "state" | "couldNotFinish">): string {
  return worker.couldNotFinish && worker.state === "blocked" ? "Could not finish" : workerStateWord(worker.state);
}

/** What the person's "Try again" says to an agent that could not finish. */
export const TRY_AGAIN = "Try again. Read your last report first, and start from what stands now. If you need something for it, say what.";

/** What a task's state is called on screen. */
export function taskStateWord(state: SwarmOverviewTaskState | undefined, questionPending = false): string {
  switch (state) {
    case "active":
      return "Working";
    case "blocked":
      return "Held up";
    case "needs_you":
      return questionPending ? "Needs you" : "Waiting for your go";
    case "review":
      return "To review";
    case "done":
      return "Done";
    case "failed":
      return "Failed";
    default:
      return "Queued";
  }
}

interface CachedMentionsEntry {
  text: string;
  mentionsProp: readonly string[] | undefined;
  result: readonly string[];
}

interface CachedSearchHaystackEntry {
  seq: number;
  sender: string;
  text: string;
  mentionsProp: readonly string[] | undefined;
  tags: readonly string[] | undefined;
  haystack: string;
}

// WeakMaps keep derived per-message parsing tied to object lifetime so settled
// board messages are never re-parsed on every filter keystroke or render.
const messageMentionsCache = new WeakMap<object, CachedMentionsEntry>();
const messageHaystackCache = new WeakMap<SwarmMessage, CachedSearchHaystackEntry>();

function isSortedBySeq(messages: readonly SwarmMessage[]): boolean {
  for (let i = 1; i < messages.length; i++) {
    if (messages[i].seq < messages[i - 1].seq) return false;
  }
  return true;
}

function orderedMessages(messages: readonly SwarmMessage[]): readonly SwarmMessage[] {
  return isSortedBySeq(messages) ? messages : [...messages].sort((a, b) => a.seq - b.seq);
}

function getMessageSearchHaystack(msg: SwarmMessage): string {
  const cached = messageHaystackCache.get(msg);
  if (
    cached &&
    cached.seq === msg.seq &&
    cached.sender === msg.sender &&
    cached.text === msg.text &&
    cached.mentionsProp === msg.mentions &&
    cached.tags === msg.tags
  ) {
    return cached.haystack;
  }

  const mentions = getMessageMentions(msg);
  const parts: string[] = [
    `#${msg.seq}`,
    msg.sender.toLowerCase(),
    msg.text.toLowerCase(),
  ];
  for (const mention of mentions) {
    parts.push(`@${mention}`);
  }
  if (msg.tags) {
    for (const tag of msg.tags) {
      parts.push(tag.toLowerCase());
    }
  }
  const haystack = parts.join(" ");
  messageHaystackCache.set(msg, {
    seq: msg.seq,
    sender: msg.sender,
    text: msg.text,
    mentionsProp: msg.mentions,
    tags: msg.tags,
    haystack,
  });
  return haystack;
}

/** Normalize a worker handle by trimming whitespace, stripping leading `@`, and lowercasing. */
export function normalizeHandle(raw: string): string {
  if (typeof raw !== "string") return "";
  return raw.trim().replace(/^@+/, "").toLowerCase();
}

/**
 * Extract unique normalized `@mention` handles from a board message.
 * Avoids matching email addresses (e.g. `dev@example.com`).
 */
export function extractMentions(text: string): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  MENTION_BOUNDARY_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MENTION_BOUNDARY_RE.exec(text)) !== null) {
    const handle = match[2].toLowerCase();
    if (!seen.has(handle)) {
      seen.add(handle);
      ordered.push(handle);
    }
  }
  return ordered;
}

/** Return the normalized mention handles for a message (falling back to parsing `text`). */
export function getMessageMentions(message: Pick<SwarmMessage, "text" | "mentions">): readonly string[] {
  const cached = messageMentionsCache.get(message);
  if (cached && cached.text === message.text && cached.mentionsProp === message.mentions) {
    return cached.result;
  }

  let result: string[];
  if (message.mentions && message.mentions.length > 0) {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of message.mentions) {
      const normalized = normalizeHandle(raw);
      if (normalized && !seen.has(normalized)) {
        seen.add(normalized);
        out.push(normalized);
      }
    }
    result = out;
  } else {
    result = extractMentions(message.text);
  }

  const frozen = Object.freeze(result);
  messageMentionsCache.set(message, {
    text: message.text,
    mentionsProp: message.mentions,
    result: frozen,
  });
  return frozen;
}

/**
 * What a message reports of its sender's work: finished (`[done]`), stuck (`[blocked]`) or given up (`[failed]`), at the
 * start of a line or as the last thing said. Inside a sentence, in quotation marks or in code the word is only talked
 * about. The board's own rule is `parse_done_marker` in swarm_board.rs, and like there the first of them counts.
 */
export function reportIn(text: string): keyof typeof MARKERS | null {
  const said = text.replace(CODE_RE, "x");
  const reported = (Object.keys(MARKERS) as (keyof typeof MARKERS)[]).find((word) => MARKERS[word].some((form) => form.test(said)));
  return reported ?? null;
}

/** Whether a message reports its sender's work as finished. */
export function parseDoneMarker(text: string): boolean {
  return reportIn(text) === "done";
}

/**
 * The team with each agent as its last word leaves it: one that is stuck or gave up is held up and not ready for more,
 * wherever it works. The runtime says so itself only of agents on another device.
 */
export function withLastReports<T extends SwarmBoardState>(state: T): T {
  const open = new Set(
    state.workers.filter((w) => w.state === "waiting" || w.state === "done" || w.state === "blocked").map((w) => normalizeHandle(w.name)),
  );
  // It reports to nobody.
  open.delete("coordinator");
  const said = new Map<string, ReturnType<typeof reportIn>>();
  for (let i = state.messages.length - 1; i >= 0 && said.size < open.size; i -= 1) {
    const sender = normalizeHandle(state.messages[i].sender);
    if (open.has(sender) && !said.has(sender)) said.set(sender, reportIn(state.messages[i].text));
  }
  let changed = false;
  const workers = state.workers.map((w) => {
    const report = said.get(normalizeHandle(w.name));
    if (report !== "blocked" && report !== "failed") return w;
    changed = true;
    return { ...w, state: "blocked" as const, ...(report === "failed" ? { couldNotFinish: true } : {}) };
  });
  return changed ? { ...state, workers } : state;
}

/** Extract unique normalized `@#channel` mentions from a board message. */
export function extractChannelMentions(text: string): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  CHANNEL_MENTION_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CHANNEL_MENTION_RE.exec(text)) !== null) {
    const channel = match[2].toLowerCase();
    if (!seen.has(channel)) {
      seen.add(channel);
      ordered.push(channel);
    }
  }
  return ordered;
}

/** Return the effective model label for a worker (`appliedModel || desiredModel || model`). */
export function getWorkerEffectiveModel(
  worker: Pick<SwarmWorker, "model" | "desiredModel" | "appliedModel">,
): string {
  const applied = worker.appliedModel?.trim();
  if (applied) return applied;
  const desired = worker.desiredModel?.trim();
  if (desired) return desired;
  return worker.model?.trim() || "";
}

/**
 * Split message text into renderable segments (`text`, `@mention`, `@#channel`, and `#seq` references)
 * without losing whitespace or punctuation.
 */
export function tokenizeMessageContent(text: string): MessageSegment[] {
  const segments: MessageSegment[] = [];
  let cursor = 0;
  TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = TOKEN_RE.exec(text)) !== null) {
    const prefix = match[1];
    const token = match[2];
    const tokenStart = match.index + prefix.length;

    if (tokenStart > cursor) {
      segments.push({ kind: "text", value: text.slice(cursor, tokenStart) });
    }

    if (token.startsWith("@#")) {
      segments.push({
        kind: "channel",
        value: token,
        channel: token.slice(2).toLowerCase(),
      });
    } else if (token.startsWith("@")) {
      segments.push({
        kind: "mention",
        value: token,
        handle: token.slice(1).toLowerCase(),
      });
    } else if (token.startsWith("#")) {
      const seq = Number.parseInt(token.slice(1), 10);
      if (Number.isFinite(seq) && seq > 0) {
        segments.push({ kind: "seqRef", value: token, seq });
      } else {
        segments.push({ kind: "text", value: token });
      }
    }

    cursor = tokenStart + token.length;
  }

  if (cursor < text.length) {
    segments.push({ kind: "text", value: text.slice(cursor) });
  }

  return segments;
}

/** Whether a message addresses `workerHandle` directly or via `@all`. */
export function messageMentionsWorker(
  message: Pick<SwarmMessage, "text" | "mentions">,
  workerHandle: string,
  includeAll = true,
): boolean {
  const target = normalizeHandle(workerHandle);
  if (!target) return false;
  const mentions = getMessageMentions(message);
  if (mentions.includes(target)) return true;
  if (includeAll && mentions.includes("all")) return true;
  return false;
}

/** Count unread messages on the board, or, of the loaded ones, those mentioning a specific worker. */
export function getUnreadCount(state: SwarmBoardState, forWorker?: string): number {
  let count = 0;
  const target = forWorker ? normalizeHandle(forWorker) : null;
  for (const msg of state.messages) {
    if (msg.seq <= state.lastReadSeq) continue;
    if (target) {
      if (normalizeHandle(msg.sender) === target) continue;
      if (!messageMentionsWorker(msg, target, true)) continue;
    }
    count += 1;
  }
  if (target) return count;
  // The older ones that are not loaded: a board's numbers have no gaps, so the first one loaded says how many are unread.
  const olderUnread = (state.messages[0]?.seq ?? 0) - 1 - state.lastReadSeq;
  return count + Math.min(state.earlierMessages ?? 0, Math.max(0, olderUnread));
}

/** Aggregate live worker roster and unread message counters. */
export function getSwarmStatusCounts(state: SwarmBoardState): SwarmStatusCounts {
  const counts: SwarmStatusCounts = {
    totalWorkers: state.workers.length,
    working: 0,
    waiting: 0,
    blocked: 0,
    stopped: 0,
    done: 0,
    killed: 0,
    totalMessages: state.messages.length,
    unreadMessages: getUnreadCount(state),
  };

  for (const worker of state.workers) {
    counts[worker.state] += 1;
  }

  return counts;
}

/** Group board messages chronologically into goal threads (plus a General bucket if unthreaded messages exist). */
export function groupMessagesByThread(state: SwarmBoardState): SwarmThreadGroup[] {
  const threadMap = new Map<string, SwarmGoalThread>();
  for (const thread of state.threads) {
    threadMap.set(thread.id, thread);
  }

  const bucket = new Map<string, SwarmMessage[]>();
  for (const thread of state.threads) {
    bucket.set(thread.id, []);
  }

  const sortedMessages = orderedMessages(state.messages);
  for (const msg of sortedMessages) {
    const tid = msg.threadId && threadMap.has(msg.threadId) ? msg.threadId : GENERAL_THREAD_ID;
    let list = bucket.get(tid);
    if (!list) {
      list = [];
      bucket.set(tid, list);
    }
    list.push(msg);
  }

  const groups: SwarmThreadGroup[] = [];

  for (const thread of state.threads) {
    const messages = bucket.get(thread.id) ?? [];
    groups.push(buildThreadGroup(thread, messages, state.lastReadSeq));
  }

  const generalMessages = bucket.get(GENERAL_THREAD_ID);
  if (generalMessages && generalMessages.length > 0 && !threadMap.has(GENERAL_THREAD_ID)) {
    const generalThread: SwarmGoalThread = {
      id: GENERAL_THREAD_ID,
      title: "General Hive Feed",
      goal: "Unthreaded coordination messages",
      status: "active",
      createdAt: generalMessages[0].createdAt,
    };
    groups.push(buildThreadGroup(generalThread, generalMessages, state.lastReadSeq));
  }

  return groups;
}

function buildThreadGroup(
  thread: SwarmGoalThread,
  messages: SwarmMessage[],
  lastReadSeq: number,
): SwarmThreadGroup {
  const participantsSet = new Set<string>();
  let unreadCount = 0;

  for (const msg of messages) {
    participantsSet.add(normalizeHandle(msg.sender));
    for (const mention of getMessageMentions(msg)) {
      if (mention !== "all") participantsSet.add(mention);
    }
    if (msg.seq > lastReadSeq) unreadCount += 1;
  }

  const latest = messages.length > 0 ? messages[messages.length - 1] : null;
  return {
    thread,
    messages,
    participants: [...participantsSet],
    unreadCount,
    latestSeq: latest?.seq ?? null,
    latestAt: latest?.createdAt ?? null,
  };
}

/** Filter chronological swarm board messages by worker, `@mention`, thread, unread state, or search query. */
export function filterSwarmMessages(
  state: SwarmBoardState,
  filter: SwarmBoardFilter = {},
): SwarmMessage[] {
  const workerFilter = filter.worker ? normalizeHandle(filter.worker) : null;
  const mentionFilter = filter.mention ? normalizeHandle(filter.mention) : null;
  const threadFilter = filter.threadId?.trim() || null;
  const query = filter.query?.trim().toLowerCase() || null;

  const sortedMessages = orderedMessages(state.messages);
  if (!filter.onlyUnread && !threadFilter && !workerFilter && !mentionFilter && !query) {
    return sortedMessages === state.messages ? state.messages.slice() : (sortedMessages as SwarmMessage[]);
  }

  const knownThreadIds = threadFilter ? new Set(state.threads.map((t) => t.id)) : null;

  return sortedMessages.filter((msg) => {
    if (filter.onlyUnread && msg.seq <= state.lastReadSeq) {
      return false;
    }

    if (threadFilter && knownThreadIds) {
      const effectiveThreadId =
        msg.threadId && knownThreadIds.has(msg.threadId) ? msg.threadId : GENERAL_THREAD_ID;
      if (effectiveThreadId !== threadFilter) return false;
    }

    if (workerFilter) {
      const isSender = normalizeHandle(msg.sender) === workerFilter;
      const isMentioned = messageMentionsWorker(msg, workerFilter, true);
      if (!isSender && !isMentioned) return false;
    }

    if (mentionFilter) {
      const includeAll = mentionFilter !== "all";
      if (!messageMentionsWorker(msg, mentionFilter, includeAll)) return false;
    }

    if (query) {
      if (!getMessageSearchHaystack(msg).includes(query)) return false;
    }

    return true;
  });
}

/** Filter worker roster cards by query against name, model, owned slice, role, or machine host. */
export function filterSwarmWorkers(
  workers: readonly SwarmWorker[],
  query: string,
): SwarmWorker[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...workers];
  return workers.filter((worker) => {
    const haystack = [
      worker.name,
      worker.agent ?? "",
      worker.model,
      worker.effort ?? "",
      worker.state,
      worker.ownedSlice,
      worker.role ?? "",
      worker.machineTarget.kind,
      worker.machineTarget.hostId,
      worker.machineTarget.label ?? "",
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(needle);
  });
}

/** Format a human-readable machine target badge label (consistent with Phase 1 fleet). */
export function formatMachineTargetLabel(target: SwarmMachineTarget): string {
  if (target.label?.trim()) return target.label.trim();
  if (target.kind === "auto") return "Auto";
  if (target.kind === "local") return target.hostId || "local";
  if (target.kind === "machine") return `machine:${target.hostId}`;
  if (target.kind === "ssh") return `ssh:${target.hostId}`;
  return `vm:${target.hostId}`;
}

/** Concise category badge label for a target device kind. */
export function formatMachineTargetKindBadge(kind: SwarmMachineKind): string {
  switch (kind) {
    case "auto":
      return "Auto";
    case "machine":
      return "Machine";
    case "ssh":
      return "SSH";
    case "cloud-vm":
      return "Cloud VM";
    case "local":
    default:
      return "Local";
  }
}

/** Build a quick-reply mention prefix for the composer. */
export function formatMentionReplyPrefix(targetWorker: string, replyToSeq?: number): string {
  const handle = normalizeHandle(targetWorker);
  if (!handle) return "";
  if (typeof replyToSeq === "number" && replyToSeq > 0) {
    return `@${handle} (re #${replyToSeq}) `;
  }
  return `@${handle} `;
}

export interface AppendSwarmMessageInput {
  sender: string;
  text: string;
  createdAt?: string;
  threadId?: string;
  replyToSeq?: number;
  tags?: string[];
}

/** Append a message to the board state with auto-assigned `seq`, parsed `@mentions`, and `[done]` detection. */
export function appendSwarmMessage(
  state: SwarmBoardState,
  input: AppendSwarmMessageInput,
): { state: SwarmBoardState; message: SwarmMessage } {
  const maxSeq = state.messages.reduce((max, msg) => Math.max(max, msg.seq), 0);
  const nextSeq = maxSeq + 1;
  const text = input.text.trim();
  const message: SwarmMessage = {
    seq: nextSeq,
    sender: normalizeHandle(input.sender) || input.sender.trim(),
    text,
    createdAt: input.createdAt ?? new Date().toISOString(),
    ...(input.threadId ? { threadId: input.threadId } : {}),
    mentions: extractMentions(text),
    ...(typeof input.replyToSeq === "number" ? { replyToSeq: input.replyToSeq } : {}),
    isDone: parseDoneMarker(text),
    ...(input.tags && input.tags.length > 0 ? { tags: [...input.tags] } : {}),
  };

  return {
    message,
    state: {
      ...state,
      messages: [...state.messages, message],
    },
  };
}

/** Mark board messages as read up to `upToSeq` (defaults to the current highest message sequence). */
export function markSwarmBoardRead(state: SwarmBoardState, upToSeq?: number): SwarmBoardState {
  const headSeq = state.messages.reduce((max, msg) => Math.max(max, msg.seq), state.lastReadSeq);
  const targetSeq = typeof upToSeq === "number" ? Math.max(state.lastReadSeq, upToSeq) : headSeq;
  if (targetSeq === state.lastReadSeq) return state;
  return {
    ...state,
    lastReadSeq: targetSeq,
  };
}
