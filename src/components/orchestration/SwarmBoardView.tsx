/**
 * The live team of a session (PRO-616, PRO-624): a coordinator and the agents it started.
 *
 * It answers in this order: what waits for the person, what is held up, what is being worked on, and how far the whole
 * is. Beside that overview are what the agents say to each other (Messages), who they are and what can be done with
 * each (Agents), and how they hang together (Map). The raw data behind it is in the header's menu.
 */
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type MutableRefObject,
} from "react";
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleCheck,
  Copy,
  CornerUpLeft,
  Download,
  ListFilter,
  Maximize2,
  Minimize2,
  EllipsisVertical,
  Pause,
  Play,
  Plus,
  Search,
  Send,
  SkipBack,
  SquarePen,
  Trash2,
  X,
} from "@/icons";
import { AgentMark, agentName } from "@/components/AgentMark";
import {
  formatModelEffortLabel,
  ModelSelectionDialog,
  type ModelSelectionValue,
} from "@/components/models/ModelSelectionDialog";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/menu";
import { StateWord } from "@/components/ui/page";
import { StatusPinwheel, type PinwheelState } from "@/components/ui/StatusPinwheel";
import {
  SwarmAllAvatar,
  SwarmHiveGraph,
  SwarmHoneycombGraph,
  SwarmMascotAvatar,
  tellingNames,
} from "@/components/orchestration/SwarmHiveGraph";
import { TaskDagDock } from "@/components/orchestration/TaskDagDock";
import { WithTooltip } from "@/components/ui/tooltip";
import { errorMessage } from "@/lib/api";
import { copyText } from "@/lib/clipboard";
import { confirmInApp } from "@/lib/confirm";
import { useCloudCatalog } from "@/lib/cloudCatalog";
import { cn } from "@/lib/cn";
import { useMachineCatalog } from "@/lib/machineCatalog";
import { useMachineConnections } from "@/lib/machineConnections";
import { useModels } from "@/lib/models";
import {
  extractMentions,
  filterSwarmMessages,
  filterSwarmWorkers,
  formatMentionReplyPrefix,
  getMessageMentions,
  getSwarmStatusCounts,
  getWorkerEffectiveModel,
  groupMessagesByThread,
  normalizeHandle,
  parseDoneMarker,
  tokenizeMessageContent,
  TRY_AGAIN,
  withLastReports,
  workerWord,
  type MessageSegment,
  type PublishedSwarmOverview,
  type SwarmBoardState,
  type SwarmHeldWake,
  type SwarmHostStats,
  type SwarmMachineTarget,
  type SwarmMessage,
  type SwarmOverviewTask,
  type SwarmOverviewTaskState,
  type SwarmWorker,
  type SwarmWorkerState,
} from "@/lib/swarmBoard";
import { limitTime } from "@terminalx/portable/heldQueue";
import { readingPlace, rememberReadingPlace, rememberSwarmTab, shownSwarmTab, UNFOLDED_AGENT, useTeamState } from "@/lib/swarmBoardMemory";
import type { SwarmPlanTask, SwarmWorkspaceMode } from "@/lib/swarmClient";
import { parseMachineTargetToken } from "@/lib/swarmCommand";
import { workerPlace } from "@/components/orchestration/workerPlace";
import { buildSwarmTargetOptions, formatMachineTargetToken } from "@/lib/swarmConfig";
import type { DagMachineTarget, DagNode, DagNodeStatus, TaskDag } from "@/lib/taskDag";

export type SwarmBoardTab = "overview" | "board" | "members" | "graph" | "raw" | "hive";
export type SwarmGraphMode = "hive" | "mentions" | "dag";
export type SwarmBoardCategoryFilter = "all" | "mentions" | "done" | "decisions";
type NormalizedSwarmTab = "overview" | "board" | "members" | "graph" | "raw";

export interface SwarmMessageDraft {
  text: string;
  threadId?: string;
  replyToSeq?: number;
  mentions: string[];
}

export interface AddWorkerDraft {
  name: string;
  brief: string;
  agent?: string;
  model?: string;
  effort?: string;
  workspaceMode: SwarmWorkspaceMode;
  machineTarget?: SwarmMachineTarget;
  /** The project on the chosen paired machine, by its id there, when that machine has several. */
  project?: string;
}

export interface SwarmRunHistoryItem {
  swarmId: string;
  runNumber: number;
  title: string;
  goal?: string;
  isLive: boolean;
  isSuperseded: boolean;
  supersededBy?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface SwarmBoardViewProps {
  state: SwarmBoardState;
  /** Optional explicit published overview (defaults to `state.overview`). */
  overview?: PublishedSwarmOverview | null;
  /** Optional explicit host telemetry stats (defaults to `state.hostStats`). */
  hostStats?: SwarmHostStats | null;
  /** Initial active view tab (defaults to the one last shown for this team, else `"overview"`; `"hive"` maps to `"graph"`). */
  initialTab?: SwarmBoardTab;
  /** Handle of the current viewer/sender when composing quick replies (defaults to `"coordinator"`). */
  currentHandle?: string;
  /** Optional swarm plan tasks to surface task progress and synthesize Graph -> DAG. */
  tasks?: readonly SwarmPlanTask[];
  /** Optional explicit Task DAG rendered inside Graph -> DAG sub-view. */
  dag?: TaskDag | null;
  /** Optional raw snapshot payload for the Raw JSON inspector (defaults to composed live state). */
  rawPayload?: unknown;
  /** Whether this board is connected to a live Rust swarm runtime. */
  isLive?: boolean;
  /** Optional controlled maximized state for the header expand toggle. */
  expanded?: boolean;
  /** Optional callback invoked when the header expand/maximize toggle is clicked. */
  onToggleExpand?: (next: boolean) => void;
  /** Hide the internal expand toggle when hosted inside RightPanel (which has its own maximize button). */
  hideExpandToggle?: boolean;
  /** Whether clicking a worker also opens the inline inspector drawer (default true). */
  inlineWorkerInspector?: boolean;
  /** Called when the user submits a message from the on-demand reply / post composer. */
  /** Rejects when the message could not be sent: the board then says why and keeps the text. */
  onSendMessage?: (draft: SwarmMessageDraft) => unknown;
  /** Read the messages before those in `state`, when it says that there are some. */
  onLoadEarlier?: () => void;
  loadingEarlier?: boolean;
  earlierError?: string | null;
  /** Called when the user marks the board read up to the latest message seq. */
  onMarkRead?: (upToSeq: number) => void;
  /** Called when a user clicks an agent on the map or beside a task. Its row and its tile show it on the board itself. */
  onSelectWorker?: (worker: SwarmWorker) => void;
  /**
   * Called when the user opens a worker's own agent tab from its Members row
   * ("Open tab"). Offered only for a worker that has a tab (`tabId`).
   */
  onOpenWorkerTab?: (worker: SwarmWorker) => void;
  /** Called when the user adds a worker inline from the Members tab. */
  onAddWorker?: (draft: AddWorkerDraft) => Promise<unknown> | void;
  /** Called when the user switches a worker's model inline. */
  onSwitchWorkerModel?: (
    name: string,
    model: string,
    options?: { agent?: string | null; effort?: string | null },
  ) => Promise<unknown> | void;
  /** Called when the user kills a worker. */
  onKillWorker?: (name: string) => Promise<unknown> | void;
  /** Optional Task DAG gate handlers when `dag` is supplied. */
  onApproveGate?: (nodeId: string, reason?: string) => void;
  onRejectGate?: (nodeId: string, reason?: string) => void;
  onStartNode?: (nodeId: string) => void;
  /** Optional callback invoked when exporting the Graph SVG (`hive` or `mentions`). */
  onExportGraphSvg?: (svgMarkup: string, mode: "hive" | "mentions") => void;
  /**
   * A question or approval from this swarm is waiting on the person right now. Only then do tasks the coordinator
   * marked `needs_you` show as "Needs you"; otherwise they wait for the person's go, as queued work.
   */
  questionPending?: boolean;
  /** The workers whose own chat waits for an answer or an approval now, by handle. */
  waitingHandles?: ReadonlySet<string>;
  /** Default worker workspace mode inherited from session / project / global config (defaults to "inherit"). */
  defaultWorkspaceMode?: SwarmWorkspaceMode;
  /** Default worker agent inherited from session / project / global config. */
  defaultWorkerAgent?: string | null;
  /** Default worker model inherited from session / project / global config. */
  defaultWorkerModel?: string | null;
  /** Default worker effort inherited from session / project / global config. */
  defaultWorkerEffort?: string | null;
  /**
   * Where the team is led when that is not this computer. Its agents can only work where that machine reaches:
   * there alone without the app (`hasWindow` false), else also on what is paired with it, which is not known here.
   */
  ledElsewhere?: { name: string; hasWindow: boolean } | null;
  /** Default worker machine target inherited from session / project / global config. */
  defaultMachineTarget?: SwarmMachineTarget | null;
  /** Ordered run-history chain (oldest -> newest) when this swarm belongs to a multi-run task chain. */
  runHistory?: readonly SwarmRunHistoryItem[];
  /** Currently inspected run's `swarmId` (defaults to `state.swarmId`). */
  selectedRunId?: string;
  /** Called when the user selects a run from the run-history selector or clicks "Jump to latest". */
  onSelectRun?: (swarmId: string) => void;
  /** Whether the currently displayed run is read-only (e.g. inspecting a superseded run). */
  readOnly?: boolean;
  className?: string;
}

const WORKSPACE_MODE_LABEL: Record<SwarmWorkspaceMode, string> = {
  inherit: "The main agent’s folder",
  share: "One shared folder",
  branch: "Its own branch",
};

const DECISION_RE =
  /(?:^|\s)(\[decision\]|\[approved\]|\[rejected\]|decision:|approved\b|rejected\b|decided\b)/i;

const BOILERPLATE_MARKER_RE =
  /(<SYSTEM_MESSAGE>|Strict Ownership|MANDATORY\s+[A-Z]|Verification before posting|You have just started\.|Your assignment \(recorded on the board|```)/i;

interface WorkerTelemetry {
  tokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  turns?: number;
  steps?: number;
  brief?: string;
  worktreePath?: string;
  lastPostSeq?: number;
}

function getWorkerWorkspaceMode(worker: SwarmWorker): SwarmWorkspaceMode | null {
  const mode = (worker as SwarmWorker & { workspaceMode?: SwarmWorkspaceMode }).workspaceMode;
  return mode === "inherit" || mode === "share" || mode === "branch" ? mode : null;
}

function getWorkerTelemetry(worker: SwarmWorker): WorkerTelemetry {
  const ext = worker as SwarmWorker & {
    tokens?: number;
    tokenCount?: number;
    inputTokens?: number;
    outputTokens?: number;
    cachedTokens?: number;
    turns?: number;
    turnCount?: number;
    steps?: number;
    stepCount?: number;
    brief?: string;
    worktreePath?: string;
    lastPostSeq?: number;
  };
  return {
    tokens: typeof ext.tokens === "number" ? ext.tokens : ext.tokenCount,
    inputTokens: typeof ext.inputTokens === "number" ? ext.inputTokens : undefined,
    outputTokens: typeof ext.outputTokens === "number" ? ext.outputTokens : undefined,
    cachedTokens: typeof ext.cachedTokens === "number" ? ext.cachedTokens : undefined,
    turns: typeof ext.turns === "number" ? ext.turns : ext.turnCount,
    steps: typeof ext.steps === "number" ? ext.steps : ext.stepCount,
    brief: ext.brief,
    worktreePath: ext.worktreePath,
    lastPostSeq: ext.lastPostSeq,
  };
}

function formatNumberWithCommas(n: number): string {
  return n.toLocaleString("en-US");
}

function formatBytesSize(text: string): string {
  const bytes = new TextEncoder().encode(text).length;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function formatMessageTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  let hours = date.getHours();
  const minutes = String(date.getMinutes()).padStart(2, "0");
  const period = hours >= 12 ? "PM" : "AM";
  hours = hours % 12 || 12;
  return `${hours}:${minutes} ${period}`;
}

function formatDurationSpan(messages: readonly SwarmMessage[]): string {
  if (messages.length < 2) return "";
  const first = new Date(messages[0].createdAt).getTime();
  const last = new Date(messages[messages.length - 1].createdAt).getTime();
  if (Number.isNaN(first) || Number.isNaN(last) || last <= first) return "";
  const totalSec = Math.round((last - first) / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60);
    return `over ${hrs}h ${mins % 60}m`;
  }
  if (mins > 0) return `over ${mins}m ${secs}s`;
  return `over ${secs}s`;
}

function isDecisionMessage(msg: SwarmMessage): boolean {
  if (msg.tags?.some((tag) => /decision|gate|approval/i.test(tag))) return true;
  return DECISION_RE.test(msg.text);
}

interface MessageSummaryInfo {
  summary: string;
  isVerbose: boolean;
  hiddenLines: number;
}

interface CachedMessageRenderData {
  text: string;
  sender: string;
  createdAt: string;
  senderHandle: string;
  summaryInfo: MessageSummaryInfo;
  collapsedSegments: MessageSegment[];
  expandedSegments: MessageSegment[] | null;
  formattedTime: string;
}

// WeakMap avoids retaining old messages while preventing redundant regex,
// timestamp formatting, and tokenization work on settled rows.
const messageRenderCache = new WeakMap<SwarmMessage, CachedMessageRenderData>();

function summarizeSwarmMessage(text: string): MessageSummaryInfo {
  const lines = text.split("\n");
  const hasBoilerplate = BOILERPLATE_MARKER_RE.test(text);
  const isVerbose = (hasBoilerplate && text.length > 200) || lines.length > 6 || text.length > 360;
  if (!isVerbose) {
    return { summary: text, isVerbose: false, hiddenLines: 0 };
  }

  const meaningful = lines
    .map((line) => line.replace(/<\/?[A-Z_]+>/g, "").trim())
    .filter((line) => line.length > 0 && !/^[-=]{3,}$/.test(line) && !/^```/.test(line));

  const picked = meaningful.slice(0, 3).join(" ");
  const summary =
    picked.length > 240 ? `${picked.slice(0, 239).trimEnd()}…` : picked || text.slice(0, 240);
  const hiddenLines = Math.max(1, lines.length - 3);
  return { summary, isVerbose: true, hiddenLines };
}

function getCachedMessageRenderData(msg: SwarmMessage): CachedMessageRenderData {
  const cached = messageRenderCache.get(msg);
  if (
    cached &&
    cached.text === msg.text &&
    cached.sender === msg.sender &&
    cached.createdAt === msg.createdAt
  ) {
    return cached;
  }

  const summaryInfo = summarizeSwarmMessage(msg.text);
  const collapsedText = summaryInfo.isVerbose ? summaryInfo.summary : msg.text;
  const entry: CachedMessageRenderData = {
    text: msg.text,
    sender: msg.sender,
    createdAt: msg.createdAt,
    senderHandle: normalizeHandle(msg.sender),
    summaryInfo,
    collapsedSegments: tokenizeMessageContent(collapsedText),
    expandedSegments: null,
    formattedTime: formatMessageTime(msg.createdAt),
  };
  messageRenderCache.set(msg, entry);
  return entry;
}

function getMessageSegments(msg: SwarmMessage, isExpanded: boolean): MessageSegment[] {
  const data = getCachedMessageRenderData(msg);
  if (!data.summaryInfo.isVerbose || !isExpanded) {
    return data.collapsedSegments;
  }
  if (data.expandedSegments === null) {
    data.expandedSegments = tokenizeMessageContent(msg.text);
  }
  return data.expandedSegments;
}

/** How many newest messages render initially when the scroller has not been measured yet. */
const INITIAL_TAIL_MESSAGES = 40;
/** How many earlier messages load per click in the non-measured fallback mode. */
const LOAD_EARLIER_STEP = 40;
/** Estimated height of an unmeasured board message row in pixels. */
const ESTIMATED_MESSAGE_PX = 84;
/** Extra pixels rendered above and below the scroll viewport so scrolling feels seamless. */
const OVERSCAN_PX = 800;
/** Distance from the bottom edge that still counts as pinned to the newest message. */
const NEAR_BOTTOM_PX = 40;
const EMPTY_MESSAGES: SwarmMessage[] = [];
const EMPTY_WORKER_MSG_MAP = new Map<string, SwarmMessage>();
const EMPTY_POST_COUNTS = new Map<string, number>();
const EMPTY_DONE_OWNERS = new Set<string>();

function firstAfter(values: readonly number[], at: number): number {
  let lo = 0;
  let hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (values[mid] > at) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

function computeMessageTops(
  messages: readonly SwarmMessage[],
  measured: ReadonlyMap<number, number>,
  tops: number[] = [0],
  from = 0,
): number[] {
  tops.length = messages.length + 1;
  if (from === 0) tops[0] = 0;
  for (let i = from; i < messages.length; i++) {
    tops[i + 1] = tops[i] + (measured.get(messages[i].seq) ?? ESTIMATED_MESSAGE_PX);
  }
  return tops;
}

/** Compute the `[start, end)` message slice to mount for the current scroll viewport. */
export function computeVisibleMessageWindow(
  tops: readonly number[],
  scrollTop: number,
  viewportHeight: number,
  pinnedToTail: boolean,
  fallbackCount = INITIAL_TAIL_MESSAGES,
): { start: number; end: number } {
  const count = tops.length - 1;
  if (count <= INITIAL_TAIL_MESSAGES) {
    return { start: 0, end: count };
  }
  if (viewportHeight <= 0) {
    const visible = Math.max(INITIAL_TAIL_MESSAGES, fallbackCount);
    return { start: Math.max(0, count - visible), end: count };
  }
  const from = pinnedToTail ? Math.max(0, tops[count] - viewportHeight) : Math.max(0, scrollTop);
  const start = Math.min(
    Math.max(0, firstAfter(tops, from - OVERSCAN_PX) - 1),
    Math.max(0, count - 1),
  );
  const end = pinnedToTail
    ? count
    : Math.min(count, Math.max(start + 1, firstAfter(tops, from + viewportHeight + OVERSCAN_PX)));
  return { start, end: Math.max(start, end) };
}

interface SwarmComposerProps {
  swarmId: string;
  workers: readonly SwarmWorker[];
  replyTo: SwarmMessage | null;
  replyNonce: number;
  appliedReplyNonceRef: MutableRefObject<number>;
  selectedThreadId: string | null;
  onSendMessage: (draft: SwarmMessageDraft) => unknown;
  onSent?: () => void;
  onCancelReply: () => void;
  onClose: () => void;
}

/**
 * Isolated reply/post composer holding its own `draftText` state in per-team memory
 * so typing never re-renders the parent board view or any settled message rows,
 * while drafts and send errors survive board remounts.
 */
const SwarmComposer = memo(function SwarmComposer({
  swarmId,
  workers,
  replyTo,
  replyNonce,
  appliedReplyNonceRef,
  selectedThreadId,
  onSendMessage,
  onSent,
  onCancelReply,
  onClose,
}: SwarmComposerProps) {
  const [draftText, setDraftText] = useTeamState(swarmId, "draft", "");
  /** Why the last message was not sent. */
  const [sendFailed, setSendFailed] = useTeamState<string | null>(swarmId, "sendFailed", null);
  const [sending, setSending] = useTeamState(swarmId, "sending", false);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => inputRef.current?.focus(), 0);
    return () => window.clearTimeout(timer);
  }, []);

  useLayoutEffect(() => {
    if (replyNonce === 0 || appliedReplyNonceRef.current === replyNonce) return;
    appliedReplyNonceRef.current = replyNonce;
    if (replyTo) {
      const normalized = normalizeHandle(replyTo.sender);
      const prefix = formatMentionReplyPrefix(normalized, replyTo.seq);
      setDraftText((prev) => (prev.trim().startsWith(`@${normalized}`) ? prev : `${prefix}${prev}`));
    }
    const timer = window.setTimeout(() => inputRef.current?.focus(), 0);
    return () => window.clearTimeout(timer);
  }, [replyTo, replyNonce, appliedReplyNonceRef, setDraftText]);

  const insertMention = (handle: string) => {
    const normalized = normalizeHandle(handle);
    if (!normalized) return;
    setDraftText((prev) => {
      const token = `@${normalized}`;
      if (!prev.trim()) return `${token} `;
      return prev.endsWith(" ") ? `${prev}${token} ` : `${prev} ${token} `;
    });
    window.setTimeout(() => inputRef.current?.focus(), 0);
  };

  const handleSubmitMessage = async (event?: FormEvent) => {
    event?.preventDefault();
    const trimmed = draftText.trim();
    if (!trimmed || sending) return;
    setSendFailed(null);
    setSending(true);
    try {
      const sent = onSendMessage({
        text: trimmed,
        threadId: selectedThreadId ?? replyTo?.threadId,
        replyToSeq: replyTo?.seq,
        mentions: extractMentions(trimmed),
      });
      onSent?.();
      // The text stays in the field until it is sent: a refusal costs nobody what they wrote.
      await sent;
      setDraftText("");
      onCancelReply();
    } catch (e) {
      const why = errorMessage(e).replace(/^internal: /, "");
      setSendFailed(
        MAY_HAVE_ARRIVED_RE.test(why)
          ? "It may not have arrived. Look at the messages before you send it again."
          : `Not sent. ${why}`,
      );
    } finally {
      setSending(false);
    }
  };

  const handleComposerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void handleSubmitMessage();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      if (replyTo) {
        onCancelReply();
      } else {
        onClose();
      }
    }
  };

  return (
    <form
      onSubmit={(event) => void handleSubmitMessage(event)}
      data-testid="swarm-composer-form"
      className="tx-field tx-unfold mt-1 space-y-2 rounded-xl p-3"
    >
      {replyTo && (
        <div
          data-testid="swarm-replying-banner"
          className="flex items-center justify-between gap-2 text-support text-muted-foreground"
        >
          <span>
            Replying to <strong className="font-mono text-foreground">#{replyTo.seq}</strong>{" "}
            (@{normalizeHandle(replyTo.sender)})
          </span>
          <button
            type="button"
            onClick={onCancelReply}
            aria-label="Cancel reply"
            className="text-muted-foreground hover:text-foreground"
          >
            <X aria-hidden className="size-3" />
          </button>
        </div>
      )}

      <textarea
        ref={inputRef}
        data-testid="swarm-composer-input"
        rows={2}
        value={draftText}
        readOnly={sending}
        onChange={(e) => setDraftText(e.target.value)}
        onKeyDown={handleComposerKeyDown}
        placeholder="Write to the team. Name an agent with @, or use @all"
        className="w-full resize-none bg-transparent text-body text-foreground outline-none placeholder:text-faint"
      />

      {sendFailed && <p role="alert" className="text-body text-destructive">{sendFailed}</p>}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1">
          {workers
            .filter((w) => w.state !== "stopped" && w.state !== "killed")
            .map((w) => {
              const h = normalizeHandle(w.name);
              return (
                <button
                  key={w.id}
                  type="button"
                  data-testid={`swarm-mention-pill-${h}`}
                  onClick={() => insertMention(h)}
                  className="rounded-md bg-well px-2 py-0.5 font-mono text-code text-muted-foreground transition-colors hover:text-foreground"
                >
                  @{h}
                </button>
              );
            })}
          <button
            type="button"
            data-testid="swarm-mention-pill-all"
            onClick={() => insertMention("all")}
            className="rounded-md bg-well px-2 py-0.5 font-mono text-code text-muted-foreground transition-colors hover:text-foreground"
          >
            @all
          </button>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={onClose}
            className="h-6 rounded-md px-2 text-body text-muted-foreground hover:bg-well hover:text-foreground"
          >
            Cancel
          </button>
          <Button
            type="submit"
            size="xs"
            disabled={sending || !draftText.trim()}
            data-testid="swarm-composer-send"
          >
            <Send aria-hidden className="size-3" />
            Send
          </Button>
        </div>
      </div>
    </form>
  );
});

export interface SwarmMessageRowProps {
  msg: SwarmMessage;
  senderState: SwarmWorkerState | undefined;
  isExpanded: boolean;
  canReply: boolean;
  onToggleFrom: (senderHandle: string) => void;
  onToggleMention: (handle: string) => void;
  onSelectChannel: (channelToken: string) => void;
  onReply: (msg: SwarmMessage) => void;
  onToggleExpand: (seq: number) => void;
}

/** Memoized message row backed by per-message WeakMap caches for summary, tokens, and time. */
export const SwarmMessageRow = memo(function SwarmMessageRow({
  msg,
  senderState,
  isExpanded,
  canReply,
  onToggleFrom,
  onToggleMention,
  onSelectChannel,
  onReply,
  onToggleExpand,
}: SwarmMessageRowProps) {
  const cached = getCachedMessageRenderData(msg);
  const { senderHandle, summaryInfo, formattedTime } = cached;
  const isCoord = senderHandle === "coordinator";
  const mentions = getMessageMentions(msg);
  const segments = getMessageSegments(msg, isExpanded);

  return (
    <article
      data-testid={`swarm-message-${msg.seq}`}
      data-swarm-seq={msg.seq}
      className="group flex items-start gap-2.5 py-2.5"
    >
      <SwarmMascotAvatar
        name={msg.sender}
        state={senderState}
        isCoordinator={isCoord}
        size={24}
        className="mt-0.5 rounded-md"
      />

      <div className="min-w-0 flex-1">
        {/* Header: @from -> @to   ...   #seq · 12:32 AM */}
        <div className="flex items-baseline justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-1.5">
            <button
              type="button"
              onClick={() => onToggleFrom(senderHandle)}
              className="text-body font-semibold text-foreground hover:underline"
            >
              @{senderHandle || msg.sender}
            </button>

            {mentions.length > 0 && (
              <span
                data-testid={`swarm-message-targets-${msg.seq}`}
                className="inline-flex flex-wrap items-baseline gap-1 text-support text-muted-foreground"
              >
                <span aria-hidden className="text-faint">
                  →
                </span>
                {mentions.map((target, idx) => (
                  <button
                    key={target}
                    type="button"
                    onClick={() => onToggleMention(target)}
                    className="hover:text-foreground hover:underline"
                  >
                    @{target}
                    {idx < mentions.length - 1 ? "," : ""}
                  </button>
                ))}
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {canReply && (
              <button
                type="button"
                data-testid={`swarm-reply-btn-${msg.seq}`}
                aria-label={`Reply to #${msg.seq}`}
                title="Reply"
                onClick={() => onReply(msg)}
                className="inline-flex size-5 items-center justify-center rounded text-muted-foreground opacity-0 transition-opacity hover:bg-well hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100"
              >
                <CornerUpLeft aria-hidden className="size-3" />
              </button>
            )}
            <span className="font-mono text-code whitespace-nowrap tabular-nums text-muted-foreground">
              #{msg.seq} · {formattedTime}
            </span>
          </div>
        </div>

        {/* Body */}
        <div className="mt-1 text-body leading-relaxed break-words whitespace-pre-wrap text-foreground/90">
          {segments.map((seg, idx) => {
            if (seg.kind === "mention") {
              return (
                <button
                  key={idx}
                  type="button"
                  onClick={() => onToggleMention(seg.handle)}
                  className="mx-0.5 inline rounded bg-well px-1 py-0.5 font-medium text-foreground transition-colors hover:bg-well/70"
                >
                  {seg.value}
                </button>
              );
            }
            if (seg.kind === "channel") {
              return (
                <button
                  key={idx}
                  type="button"
                  onClick={() => onSelectChannel(seg.value)}
                  className="mx-0.5 inline rounded bg-accent/15 px-1 py-0.5 font-mono text-code font-medium text-accent transition-colors hover:bg-accent/25"
                >
                  {seg.value}
                </button>
              );
            }
            if (seg.kind === "seqRef") {
              return (
                <code
                  key={idx}
                  className="mx-0.5 rounded bg-well px-1 py-0.5 font-mono text-code text-foreground"
                >
                  {seg.value}
                </code>
              );
            }
            return <span key={idx}>{seg.value}</span>;
          })}
        </div>

        {summaryInfo.isVerbose && (
          <button
            type="button"
            data-testid={`swarm-message-details-toggle-${msg.seq}`}
            aria-expanded={isExpanded}
            onClick={() => onToggleExpand(msg.seq)}
            className="mt-1 text-support text-muted-foreground transition-colors hover:text-foreground"
          >
            {isExpanded
              ? "Show less"
              : `Show more (${summaryInfo.hiddenLines} more lines)`}
          </button>
        )}
      </div>
    </article>
  );
});

interface SwarmMessageFeedProps {
  swarmId: string;
  messages: readonly SwarmMessage[];
  workerByHandle: ReadonlyMap<string, SwarmWorker>;
  expandedMessages: Readonly<Record<number, boolean>>;
  canReply: boolean;
  autoFollow: boolean;
  hasActiveFilters: boolean;
  filterKey: string;
  scrollToEndNonce: number;
  /** How many older messages are not here yet, and how to get them. */
  earlierCount: number;
  onLoadEarlier?: () => void;
  loadingEarlier: boolean;
  earlierError: string | null;
  onClearFilters: () => void;
  onToggleFrom: (senderHandle: string) => void;
  onToggleMention: (handle: string) => void;
  onSelectChannel: (channelToken: string) => void;
  onReply: (msg: SwarmMessage) => void;
  onToggleExpand: (seq: number) => void;
}

/**
 * Windowed board message scroller that mounts only the messages near the scroll
 * viewport (with measured spacers for off-screen rows), keeping mount and search
 * fast even on runs with thousands of messages.
 */
const SwarmMessageFeed = memo(function SwarmMessageFeed({
  swarmId,
  messages,
  workerByHandle,
  expandedMessages,
  canReply,
  autoFollow,
  hasActiveFilters,
  filterKey,
  scrollToEndNonce,
  earlierCount,
  onLoadEarlier,
  loadingEarlier,
  earlierError,
  onClearFilters,
  onToggleFrom,
  onToggleMention,
  onSelectChannel,
  onReply,
  onToggleExpand,
}: SwarmMessageFeedProps) {
  const feedScrollRef = useRef<HTMLDivElement>(null);
  const feedListRef = useRef<HTMLDivElement>(null);
  const heightsRef = useRef<Map<number, number>>(new Map());
  const topsRef = useRef<number[]>([0]);
  const seqIndexRef = useRef<Map<number, number>>(new Map());
  const messagesRef = useRef(messages);
  messagesRef.current = messages;

  const [viewportHeight, setViewportHeight] = useState(0);
  const [viewportWidth, setViewportWidth] = useState(0);
  const prevWidthRef = useRef(0);
  const [fallbackCount, setFallbackCount] = useState(INITIAL_TAIL_MESSAGES);
  const [pinnedToTail, setPinnedToTail] = useState(() => autoFollow && readingPlace(swarmId) === null);
  const pinnedToTailRef = useRef(pinnedToTail);
  pinnedToTailRef.current = pinnedToTail;
  const [awayFromFeedEnd, setAwayFromFeedEnd] = useState(() => readingPlace(swarmId) !== null);
  const [band, setBand] = useState({ start: 0, end: 0 });
  const prevLengthRef = useRef(messages.length);
  const prevAutoFollowRef = useRef(autoFollow);
  const prevFilterKeyRef = useRef(filterKey);
  const prevSwarmIdRef = useRef(swarmId);
  const prevHeightsSwarmIdRef = useRef(swarmId);
  const prevMeasuredWidthRef = useRef(0);
  const prevExpandedRef = useRef(expandedMessages);
  const prevScrollToEndNonceRef = useRef(scrollToEndNonce);

  const messageTops = useMemo(() => {
    if (prevHeightsSwarmIdRef.current !== swarmId) {
      prevHeightsSwarmIdRef.current = swarmId;
      heightsRef.current.clear();
    }
    if (viewportWidth > 0 && prevMeasuredWidthRef.current > 0 && prevMeasuredWidthRef.current !== viewportWidth) {
      heightsRef.current.clear();
    }
    if (viewportWidth > 0) {
      prevMeasuredWidthRef.current = viewportWidth;
    }
    const indices = new Map<number, number>();
    for (let i = 0; i < messages.length; i++) {
      indices.set(messages[i].seq, i);
    }
    seqIndexRef.current = indices;
    return computeMessageTops(messages, heightsRef.current);
  }, [swarmId, messages, viewportWidth]);
  topsRef.current = messageTops;

  // Older messages came in above: what is being read stays where it is.
  const firstSeqRef = useRef(messages[0]?.seq);
  const firstSeqSwarmRef = useRef(swarmId);
  useLayoutEffect(() => {
    const was = firstSeqSwarmRef.current === swarmId ? firstSeqRef.current : undefined;
    firstSeqRef.current = messages[0]?.seq;
    firstSeqSwarmRef.current = swarmId;
    const added = was === undefined ? 0 : seqIndexRef.current.get(was) ?? 0;
    const el = feedScrollRef.current;
    if (added === 0 || !el || pinnedToTailRef.current) return;
    el.scrollTop += topsRef.current[added] ?? 0;
    setBand((band) => (band.end > band.start ? { start: band.start + added, end: band.end + added } : band));
  }, [messages, swarmId]);

  const canLoadEarlier = earlierCount > 0 && !!onLoadEarlier;

  // Someone who scrolled up is reading: new messages wait below until they come back to the end.
  const goToFeedEnd = useCallback(() => {
    pinnedToTailRef.current = autoFollow;
    setPinnedToTail(autoFollow);
    setAwayFromFeedEnd(false);
    rememberReadingPlace(swarmId, null);
    const el = feedScrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [autoFollow, swarmId]);

  useLayoutEffect(() => {
    if (prevScrollToEndNonceRef.current === scrollToEndNonce) return;
    prevScrollToEndNonceRef.current = scrollToEndNonce;
    goToFeedEnd();
  }, [scrollToEndNonce, goToFeedEnd]);

  // Restore saved reading place on mount, and reset scroll window synchronously when switching swarm runs.
  useLayoutEffect(() => {
    const switched = prevSwarmIdRef.current !== swarmId;
    if (switched) {
      prevSwarmIdRef.current = swarmId;
      setFallbackCount((prev) => (prev === INITIAL_TAIL_MESSAGES ? prev : INITIAL_TAIL_MESSAGES));
    }
    const el = feedScrollRef.current;
    const place = readingPlace(swarmId);
    if (place !== null) {
      pinnedToTailRef.current = false;
      setPinnedToTail((prev) => (prev ? false : prev));
      setAwayFromFeedEnd(true);
      if (el) el.scrollTop = place;
      const height = el ? Math.round(el.clientHeight) || viewportHeight : viewportHeight;
      if (height > 0) {
        setBand(computeVisibleMessageWindow(topsRef.current, place, height, false, INITIAL_TAIL_MESSAGES));
      }
      return;
    }
    if (!switched) return;
    setAwayFromFeedEnd(false);
    if (autoFollow) {
      pinnedToTailRef.current = true;
      setPinnedToTail((prev) => (prev ? prev : true));
      setBand((prev) => (prev.start === 0 && prev.end === 0 ? prev : { start: 0, end: 0 }));
      if (el) el.scrollTop = el.scrollHeight;
    } else {
      if (el) el.scrollTop = 0;
      pinnedToTailRef.current = false;
      setPinnedToTail((prev) => (prev ? false : prev));
      setBand(computeVisibleMessageWindow(topsRef.current, 0, el?.clientHeight ?? viewportHeight, false, INITIAL_TAIL_MESSAGES));
    }
  }, [swarmId, autoFollow, viewportHeight]);

  // Reset window anchor synchronously before paint when search query or board filters change.
  useLayoutEffect(() => {
    if (prevFilterKeyRef.current === filterKey) return;
    prevFilterKeyRef.current = filterKey;
    setFallbackCount((prev) => (prev === INITIAL_TAIL_MESSAGES ? prev : INITIAL_TAIL_MESSAGES));
    const el = feedScrollRef.current;
    if (autoFollow) {
      pinnedToTailRef.current = true;
      setPinnedToTail((prev) => (prev ? prev : true));
      setAwayFromFeedEnd(false);
      rememberReadingPlace(swarmId, null);
      setBand((prev) => (prev.start === 0 && prev.end === 0 ? prev : { start: 0, end: 0 }));
      if (el) el.scrollTop = el.scrollHeight;
    } else {
      if (el) el.scrollTop = 0;
      pinnedToTailRef.current = false;
      setPinnedToTail((prev) => (prev ? false : prev));
      setBand(computeVisibleMessageWindow(topsRef.current, 0, el?.clientHeight ?? viewportHeight, false, INITIAL_TAIL_MESSAGES));
    }
  }, [filterKey, autoFollow, viewportHeight, swarmId]);

  // Keep following the newest message when already at the end or when Follow turns back on,
  // leave someone who scrolled up where they are, and immediately unpin when Follow turns off.
  useLayoutEffect(() => {
    const lengthIncreased = messages.length > prevLengthRef.current;
    const turnedOnFollow = autoFollow && !prevAutoFollowRef.current;
    const turnedOffFollow = !autoFollow && prevAutoFollowRef.current;
    prevLengthRef.current = messages.length;
    prevAutoFollowRef.current = autoFollow;

    if (autoFollow && ((lengthIncreased && pinnedToTailRef.current) || turnedOnFollow)) {
      pinnedToTailRef.current = true;
      setPinnedToTail((prev) => (prev ? prev : true));
      if (turnedOnFollow) {
        setAwayFromFeedEnd(false);
        rememberReadingPlace(swarmId, null);
      }
      const el = feedScrollRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    } else if (turnedOffFollow) {
      pinnedToTailRef.current = false;
      setPinnedToTail((prev) => (prev ? false : prev));
      const el = feedScrollRef.current;
      const height = el ? Math.round(el.clientHeight) || viewportHeight : viewportHeight;
      if (el && height > 0) {
        const next = computeVisibleMessageWindow(
          topsRef.current,
          el.scrollTop,
          height,
          false,
          fallbackCount,
        );
        setBand((was) => (was.start === next.start && was.end === next.end ? was : next));
      }
    }
  }, [messages.length, autoFollow, viewportHeight, fallbackCount, swarmId]);

  // Keep the scroll container pinned to the newest message on mount, viewport resize, and whenever pinnedToTail flips true.
  useLayoutEffect(() => {
    if (!autoFollow || !pinnedToTail) return;
    const el = feedScrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [autoFollow, pinnedToTail, messages, filterKey, swarmId, viewportHeight, viewportWidth]);

  // Track both scroller height and width so windowing adapts to viewport resizes
  // and width-driven line-wrapping invalidates stale cached row heights.
  useLayoutEffect(() => {
    const el = feedScrollRef.current;
    if (!el) return;
    const syncSize = () => {
      const nextHeight = Math.round(el.clientHeight) || 0;
      const nextWidth = Math.round(el.clientWidth) || 0;
      const widthChanged = prevWidthRef.current > 0 && nextWidth > 0 && nextWidth !== prevWidthRef.current;
      if (nextWidth > 0) prevWidthRef.current = nextWidth;
      if (widthChanged) {
        heightsRef.current.clear();
        setViewportWidth(nextWidth);
      }
      setViewportHeight((prev) => (prev === nextHeight ? prev : nextHeight));
    };
    syncSize();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(syncSize);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const readScrollWindow = useCallback(() => {
    const el = feedScrollRef.current;
    if (!el) return;
    const height = Math.round(el.clientHeight) || 0;
    const distFromBottom = el.scrollHeight - el.scrollTop - height;
    const atEnd = distFromBottom < 48;
    setAwayFromFeedEnd(!atEnd);
    rememberReadingPlace(swarmId, atEnd ? null : el.scrollTop);
    if (height <= 0) return;
    // Near the oldest one here, the next piece is read. After a failure only the button asks again.
    if (canLoadEarlier && !loadingEarlier && !earlierError && el.scrollTop < height) onLoadEarlier?.();
    if (height !== viewportHeight) {
      setViewportHeight(height);
    }
    const nearBottom = autoFollow && distFromBottom <= NEAR_BOTTOM_PX;
    if (pinnedToTailRef.current !== nearBottom) {
      pinnedToTailRef.current = nearBottom;
      setPinnedToTail(nearBottom);
    }
    const next = computeVisibleMessageWindow(
      topsRef.current,
      el.scrollTop,
      height,
      nearBottom,
      fallbackCount,
    );
    setBand((was) => (was.start === next.start && was.end === next.end ? was : next));
  }, [autoFollow, viewportHeight, fallbackCount, swarmId, canLoadEarlier, loadingEarlier, earlierError, onLoadEarlier]);

  const effectivePinnedToTail = autoFollow && pinnedToTail;
  const knownBand = band.end > band.start && band.end <= messages.length;
  const { start, end } =
    viewportHeight <= 0
      ? computeVisibleMessageWindow(messageTops, 0, viewportHeight, true, fallbackCount)
      : effectivePinnedToTail
        ? computeVisibleMessageWindow(messageTops, 0, viewportHeight, true, fallbackCount)
        : knownBand
          ? band
          : computeVisibleMessageWindow(
              messageTops,
              feedScrollRef.current?.scrollTop ?? 0,
              viewportHeight,
              false,
              fallbackCount,
            );

  // Measure rendered message rows in real browsers and anchor scrollTop when
  // above-viewport heights change so scrolling upward never jumps.
  useLayoutEffect(() => {
    if (messages.length <= INITIAL_TAIL_MESSAGES || viewportHeight <= 0) return;
    const el = feedScrollRef.current;
    const list = feedListRef.current;
    if (!el || !list) return;
    const containerTop = el.getBoundingClientRect().top;
    let changed = false;
    let firstChanged = messages.length;
    let shift = 0;

    for (const node of list.querySelectorAll<HTMLElement>(":scope > [data-swarm-seq]")) {
      const seq = Number(node.dataset.swarmSeq);
      if (!Number.isFinite(seq)) continue;
      const rect = node.getBoundingClientRect();
      const prevHeight = heightsRef.current.get(seq);
      if (rect.height <= 0 || rect.height === prevHeight) continue;
      heightsRef.current.set(seq, rect.height);
      changed = true;
      firstChanged = Math.min(firstChanged, seqIndexRef.current.get(seq) ?? messages.length);
      if (rect.bottom <= containerTop) {
        shift += rect.height - (prevHeight ?? ESTIMATED_MESSAGE_PX);
      }
    }

    const expandedChanged = prevExpandedRef.current !== expandedMessages;
    prevExpandedRef.current = expandedMessages;

    if (changed) {
      computeMessageTops(messagesRef.current, heightsRef.current, topsRef.current, firstChanged);
      const pinned = pinnedToTailRef.current && autoFollow;
      if (shift !== 0 && !pinned) {
        el.scrollTop = Math.max(0, el.scrollTop + shift);
      }
      if (pinned && !expandedChanged) {
        el.scrollTop = el.scrollHeight;
      } else if (!pinned) {
        const next = computeVisibleMessageWindow(
          topsRef.current,
          el.scrollTop,
          el.clientHeight,
          false,
          fallbackCount,
        );
        setBand((was) => (was.start === next.start && was.end === next.end ? was : next));
      }
    }
  }, [messages, start, end, expandedMessages, viewportHeight, viewportWidth, autoFollow, fallbackCount]);

  const useSpacers = messages.length > INITIAL_TAIL_MESSAGES && viewportHeight > 0;
  const topSpacerHeight = useSpacers ? (messageTops[start] ?? 0) : 0;
  const bottomSpacerHeight = useSpacers
    ? Math.max(0, (messageTops[messages.length] ?? 0) - (messageTops[end] ?? 0))
    : 0;
  const windowedMessages =
    start === 0 && end === messages.length ? messages : messages.slice(start, end);
  // The first of those that are here, or none of them fits the search: older ones may.
  const earlier = canLoadEarlier && start === 0 && (
    <div className="flex flex-col items-center gap-1 py-2">
      <button
        type="button"
        data-testid="swarm-feed-load-earlier"
        disabled={loadingEarlier}
        onClick={onLoadEarlier}
        className="rounded-md bg-well px-2.5 py-1 text-body text-muted-foreground transition-colors hover:bg-well/80 hover:text-foreground disabled:opacity-60"
      >
        {loadingEarlier ? "Reading…" : `Show earlier messages (${earlierCount} more)`}
      </button>
      {earlierError && <p role="alert" className="text-body text-destructive">{earlierError}</p>}
    </div>
  );

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        ref={feedScrollRef}
        data-testid="swarm-feed"
        onScroll={readScrollWindow}
        className="min-h-0 flex-1 overflow-y-auto scrollbar-thin"
      >
      <div ref={feedListRef} className="mx-auto flex max-w-[760px] flex-col px-4 pb-8">
        {messages.length === 0 ? (
          <div
            data-testid="swarm-feed-empty"
            className="flex flex-col items-center justify-center gap-2 py-16 text-center text-support text-muted-foreground"
          >
            <p className="font-medium text-foreground">
              {hasActiveFilters ? "No message matches" : "No messages yet"}
            </p>
            <p className="max-w-xs text-support text-muted-foreground">
              {hasActiveFilters
                ? "Clear the search and the filters to see them all."
                : "What the main agent and the agents tell each other shows up here."}
            </p>
            {hasActiveFilters && (
              <button
                type="button"
                onClick={onClearFilters}
                className="mt-1 rounded-md bg-well px-2.5 py-1 text-body font-medium text-foreground hover:bg-well/80"
              >
                Clear filters
              </button>
            )}
            {earlier}
          </div>
        ) : (
          <>
            {earlier}
            {topSpacerHeight > 0 && (
              <div
                aria-hidden
                data-testid="swarm-feed-top-spacer"
                style={{ height: topSpacerHeight }}
              />
            )}
            {start > 0 && viewportHeight <= 0 && (
              <div className="flex justify-center py-2">
                <button
                  type="button"
                  data-testid="swarm-feed-show-earlier"
                  onClick={() => setFallbackCount((prev) => prev + LOAD_EARLIER_STEP)}
                  className="rounded-md bg-well px-2.5 py-1 text-body text-muted-foreground transition-colors hover:bg-well/80 hover:text-foreground"
                >
                  Show earlier messages ({start} more)
                </button>
              </div>
            )}
            {windowedMessages.map((msg) => {
              const senderHandle = getCachedMessageRenderData(msg).senderHandle;
              const senderState = workerByHandle.get(senderHandle)?.state;
              return (
                <SwarmMessageRow
                  key={msg.seq}
                  msg={msg}
                  senderState={senderState}
                  isExpanded={Boolean(expandedMessages[msg.seq])}
                  canReply={canReply}
                  onToggleFrom={onToggleFrom}
                  onToggleMention={onToggleMention}
                  onSelectChannel={onSelectChannel}
                  onReply={onReply}
                  onToggleExpand={onToggleExpand}
                />
              );
            })}
            {bottomSpacerHeight > 0 && (
              <div
                aria-hidden
                data-testid="swarm-feed-bottom-spacer"
                style={{ height: bottomSpacerHeight }}
              />
            )}
          </>
        )}
      </div>
      </div>
      {awayFromFeedEnd && (
        <Button
          type="button"
          size="xs"
          variant="secondary"
          data-testid="swarm-feed-to-end"
          onClick={goToFeedEnd}
          className="absolute bottom-3 left-1/2 -translate-x-1/2 shadow-elevated"
        >
          <ChevronDown aria-hidden />
          Newest messages
        </Button>
      )}
    </div>
  );
});

function toDagMachineTarget(target: SwarmMachineTarget | undefined): DagMachineTarget {
  if (!target) return { kind: "local", hostId: "local" };
  if (target.kind === "local" || target.kind === "ssh" || target.kind === "cloud-vm") {
    return {
      kind: target.kind,
      hostId: target.hostId,
      ...(target.label ? { label: target.label } : {}),
    };
  }
  if (target.kind === "machine") {
    return {
      kind: "ssh",
      hostId: target.hostId,
      ...(target.label ? { label: target.label } : {}),
    };
  }
  return {
    kind: "local",
    hostId: target.hostId,
    ...(target.label ? { label: target.label } : {}),
  };
}

function buildSynthesizedTaskDag(
  state: SwarmBoardState,
  tasks: readonly SwarmPlanTask[] | undefined,
  overview: PublishedSwarmOverview | null,
): TaskDag | null {
  const workerMap = new Map(state.workers.map((w) => [normalizeHandle(w.name), w]));

  if (tasks && tasks.length > 0) {
    const statusMap: Record<SwarmPlanTask["status"], DagNodeStatus> = {
      pending: "pending",
      inProgress: "running",
      done: "done",
      blocked: "blocked",
      skipped: "skipped",
    };
    const nodes: DagNode[] = tasks.map((task) => {
      const owner = task.owner ? workerMap.get(normalizeHandle(task.owner)) : undefined;
      return {
        id: task.id,
        title: task.title,
        kind: "task",
        status: statusMap[task.status],
        dependsOn: [...task.dependsOn],
        assignedWorker: task.owner,
        machineTarget: toDagMachineTarget(owner?.machineTarget),
      };
    });
    return { id: `${state.swarmId}-dag`, title: state.title, nodes };
  }

  if (overview && overview.overview.tasks.length > 0) {
    const statusMap: Record<SwarmOverviewTaskState, DagNodeStatus> = {
      queued: "pending",
      active: "running",
      blocked: "blocked",
      needs_you: "awaiting_approval",
      review: "awaiting_approval",
      done: "done",
      failed: "failed",
    };
    const nodes: DagNode[] = overview.overview.tasks.map((task) => {
      const primaryOwner = task.owners[0];
      const owner = primaryOwner ? workerMap.get(normalizeHandle(primaryOwner)) : undefined;
      const reconciled = reconcileOverviewTaskState(task.state, task.owners, workerMap);
      return {
        id: task.id,
        title: task.title,
        description: task.note,
        kind: "task",
        status: reconciled ? statusMap[reconciled] : "pending",
        dependsOn: [],
        assignedWorker: primaryOwner,
        machineTarget: toDagMachineTarget(owner?.machineTarget),
      };
    });
    return { id: `${state.swarmId}-overview-dag`, title: state.title, nodes };
  }

  return null;
}

function normalizeInitialTab(initialTab: SwarmBoardTab | undefined): NormalizedSwarmTab {
  if (!initialTab) return "overview";
  if (initialTab === "hive") return "graph";
  return initialTab;
}

interface UnifiedTask {
  id: string;
  title: string;
  owners: string[];
  state?: SwarmOverviewTaskState;
  progress?: { done: number; total: number };
  note?: string;
  threadId?: string;
}

/** How a thread rolls up: failed/blocked, then needs you, then the rest. */
type ThreadStatus = "waiting" | "review" | "blocked" | "needs_you" | "running" | "done";

interface UnifiedThread {
  id: string;
  title: string;
  goal?: string;
  status: ThreadStatus;
  tasks: UnifiedTask[];
}

/** No answer is no refusal: the message may have arrived all the same. */
const MAY_HAVE_ARRIVED_RE = /timed out|did not answer|outcome|connection (?:dropped|changed|lost|closed)/i;
/** Why an agent stands still, on its row. */
const HELD_WORDS: Record<SwarmHeldWake["reason"], string> = {
  noPlace: "Waits for a free place",
  undelivered: "Could not be reached",
  restart: "Cut off when TerminalX closed. Write to it to go on.",
  signedOut: "Signed out",
};

/** Where a failed "Add agent" is told: no agent's name can hold a space. */
const ADD_FORM = "add form";
const TERMINAL_WORKER_STATES = new Set<string>(["killed", "stopped", "done", "failed"]);

function hasOnlyTerminalOwners(
  owners: readonly string[],
  workerByHandle: ReadonlyMap<string, SwarmWorker>,
): boolean {
  const resolved = owners
    .map((handle) => workerByHandle.get(normalizeHandle(handle)))
    .filter((worker): worker is SwarmWorker => Boolean(worker));
  return resolved.length > 0 && resolved.every((worker) => TERMINAL_WORKER_STATES.has(worker.state));
}

function reconcileOverviewTaskState(
  rawState: SwarmOverviewTaskState | undefined,
  owners: readonly string[],
  workerByHandle: ReadonlyMap<string, SwarmWorker>,
): SwarmOverviewTaskState | undefined {
  // Handed in is handed in, whatever became of its agent: it waits to be looked at.
  if (rawState !== "active") return rawState;
  const resolved = owners
    .map((handle) => workerByHandle.get(normalizeHandle(handle)))
    .filter((worker): worker is SwarmWorker => Boolean(worker));
  if (resolved.length === 0) return rawState;
  if (resolved.some((worker) => !TERMINAL_WORKER_STATES.has(worker.state))) return rawState;
  if (resolved.every((worker) => worker.state === "done")) return "done";
  return "failed";
}

function planStatusToOverviewState(status: SwarmPlanTask["status"]): SwarmOverviewTaskState {
  switch (status) {
    case "done":
    case "skipped":
      return "done";
    case "inProgress":
      return "active";
    case "blocked":
      return "blocked";
    default:
      return "queued";
  }
}

/** Every task has a place in the list: one that belongs to no thread shown goes under "Other tasks". */
function withOtherTasks(threads: UnifiedThread[], tasks: UnifiedTask[]): UnifiedThread[] {
  if (tasks.length === 0) return threads;
  return [...threads, { id: "unassigned-tasks", title: threads.length === 0 ? "Tasks" : "Other tasks", status: deriveThreadStatus(tasks), tasks }];
}

function deriveThreadStatus(
  tasks: readonly UnifiedTask[],
  fallback?: "active" | "blocked" | "completed",
): ThreadStatus {
  if (tasks.length > 0) {
    if (tasks.every((t) => t.state === "done")) return "done";
    if (tasks.some((t) => t.state === "blocked" || t.state === "failed")) return "blocked";
    // Waiting on the person is an attention state, never a fault.
    if (tasks.some((t) => t.state === "needs_you")) return "needs_you";
    if (tasks.some((t) => t.state === "active")) return "running";
    if (tasks.some((t) => t.state === "review")) return "review";
    return "waiting";
  }
  if (fallback === "completed") return "done";
  if (fallback === "blocked") return "blocked";
  return "waiting";
}

/** "updated just now", "updated 3m ago", "updated 2h ago": how long ago the overview was published. */
function overviewUpdatedText(iso: string, now: number): string | null {
  const updatedMs = Date.parse(iso);
  if (!Number.isFinite(updatedMs)) return null;
  const mins = Math.max(0, Math.floor((now - updatedMs) / 60_000));
  if (mins < 1) return "updated just now";
  return mins < 60 ? `updated ${mins}m ago` : `updated ${Math.floor(mins / 60)}h ago`;
}

/** The task states the shared status pinwheel draws; a queued task keeps its dashed ring. */
function taskPinwheel(
  state: SwarmOverviewTaskState | undefined,
  questionPending: boolean,
): PinwheelState | null {
  switch (state) {
    case "active":
      return "working";
    case "review":
      return "subagent";
    case "done":
      return "done";
    case "failed":
      return "failed";
    // Held up by another worker, not by the person: neutral and still.
    case "blocked":
      return "stopped";
    case "needs_you":
      return questionPending ? "needs-you" : null;
    default:
      return null;
  }
}

function TaskStatusDot({
  state,
  questionPending = false,
}: {
  state?: SwarmOverviewTaskState;
  questionPending?: boolean;
}) {
  const glyph = taskPinwheel(state, questionPending);
  if (glyph) return <StatusPinwheel state={glyph} decorative />;
  return (
    <span
      aria-hidden
      title={state === "needs_you" ? "Waiting for your go" : undefined}
      className="inline-block size-3.5 shrink-0 rounded-sm border border-dashed border-muted-foreground/60"
    />
  );
}

function MiniWorkerChip({
  handle,
  state,
  onClick,
}: {
  handle: string;
  state?: SwarmWorkerState;
  onClick?: () => void;
}) {
  const norm = normalizeHandle(handle) || handle;
  const isCoord = norm === "coordinator";
  const content = (
    <>
      <SwarmMascotAvatar name={norm} state={state} isCoordinator={isCoord} size={14} variant="inline" />
      <span className="truncate max-w-28">{norm}</span>
    </>
  );
  if (onClick) {
    return (
      <button
        type="button"
        title={`@${norm}`}
        onClick={onClick}
        className="inline-flex h-5 shrink-0 items-center gap-1 rounded-sm bg-well/85 pl-1 pr-2 text-body font-medium text-foreground/85 transition-colors hover:bg-well hover:text-foreground"
      >
        {content}
      </button>
    );
  }
  return (
    <span className="inline-flex h-5 shrink-0 items-center gap-1 rounded-sm bg-well/85 pl-1 pr-2 text-body font-medium text-foreground/85">
      {content}
    </span>
  );
}

function ProgressDonut({ done, total }: { done: number; total: number }) {
  const ratio = total > 0 ? Math.max(0, Math.min(1, done / total)) : 0;
  const radius = 6.5;
  const circ = 2 * Math.PI * radius;
  const dash = ratio * circ;

  if (total > 0 && done >= total) {
    return (
      <span
        aria-hidden
        className="inline-flex size-4 shrink-0 items-center justify-center rounded-sm bg-add/20 text-add"
      >
        <Check className="size-2.5 stroke-[2.5]" />
      </span>
    );
  }

  return (
    <svg aria-hidden width={16} height={16} viewBox="0 0 16 16" className="shrink-0 -rotate-90">
      <circle
        cx={8}
        cy={8}
        r={radius}
        fill="none"
        className="stroke-muted-foreground/30"
        strokeWidth={2}
      />
      {dash > 0 && (
        <circle
          cx={8}
          cy={8}
          r={radius}
          fill="none"
          className="stroke-add"
          strokeWidth={2}
          strokeLinecap="round"
          strokeDasharray={`${dash.toFixed(1)} ${circ.toFixed(1)}`}
        />
      )}
    </svg>
  );
}

export function SwarmBoardView({
  state: given,
  overview,
  hostStats,
  initialTab,
  currentHandle = "coordinator",
  tasks,
  dag,
  rawPayload,
  isLive = false,
  expanded: controlledExpanded,
  onToggleExpand,
  hideExpandToggle = false,
  inlineWorkerInspector = true,
  onSendMessage,
  onMarkRead,
  onSelectWorker,
  onOpenWorkerTab,
  onAddWorker,
  onSwitchWorkerModel,
  onKillWorker,
  onApproveGate,
  onRejectGate,
  onStartNode,
  onExportGraphSvg,
  questionPending = false,
  waitingHandles,
  defaultWorkspaceMode = "inherit",
  defaultWorkerAgent = null,
  defaultWorkerModel = null,
  defaultWorkerEffort = null,
  ledElsewhere = null,
  onLoadEarlier,
  loadingEarlier = false,
  earlierError = null,
  defaultMachineTarget = null,
  runHistory,
  selectedRunId,
  onSelectRun,
  readOnly = false,
  className,
}: SwarmBoardViewProps) {
  const state = useMemo(() => withLastReports(given), [given]);
  // Re-read the clock each minute so "updated N min ago" stays true while the board sits open.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const effectiveOverview = overview !== undefined ? overview : (state.overview ?? null);
  const effectiveHostStats = hostStats !== undefined ? hostStats : (state.hostStats ?? null);

  const [activeTab, setActiveTab] = useState<NormalizedSwarmTab>(() =>
    normalizeInitialTab(initialTab ?? (shownSwarmTab(state.swarmId) as NormalizedSwarmTab | undefined)),
  );
  useEffect(() => rememberSwarmTab(state.swarmId, activeTab), [state.swarmId, activeTab]);
  const [graphMode, setGraphMode] = useState<SwarmGraphMode>("hive");
  const [internalExpanded, setInternalExpanded] = useState(false);
  const isExpanded = controlledExpanded !== undefined ? controlledExpanded : internalExpanded;

  // Overview state
  const [selectedTeamHandle, setSelectedTeamHandle] = useState<string | null>(null);
  const [threadOpenMap, setThreadOpenMap] = useState<Record<string, boolean>>({});

  // Board filter & composer state
  const [query, setQuery] = useState("");
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [fromFilter, setFromFilter] = useState<string>("");
  const [mentionFilter, setMentionFilter] = useState<string | null>(null);
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(null);
  const [categoryFilter, setCategoryFilter] = useState<SwarmBoardCategoryFilter>("all");
  const [onlyUnread, setOnlyUnread] = useState(false);
  const [autoFollow, setAutoFollow] = useState(true);
  const [expandedMessages, setExpandedMessages] = useState<Record<number, boolean>>({});
  // What the person is writing outlives the board: it is drawn anew while a team runs.
  const [composerOpen, setComposerOpen] = useTeamState(state.swarmId, "composerOpen", false);
  const [replyTo, setReplyTo] = useTeamState<SwarmMessage | null>(state.swarmId, "replyTo", null);
  const [replyNonce, setReplyNonce] = useState(0);
  const appliedReplyNonceRef = useRef(0);
  const [scrollToEndNonce, setScrollToEndNonce] = useState(0);
  const graphPanelRef = useRef<HTMLDivElement>(null);

  // Members tab state
  const modelCatalog = useModels();
  const machineConnections = useMachineConnections();
  const cloudCatalog = useCloudCatalog();
  const placeOf = useCallback((worker: SwarmWorker) => workerPlace(worker, machineConnections), [machineConnections]);
  // A default set on this computer names machines the other one does not know.
  const defaultTargetToken = (!ledElsewhere && formatMachineTargetToken(defaultMachineTarget)) || "local";
  const [memberQuery, setMemberQuery] = useState("");
  // Kept with the team: the panel takes the board away while it shows something else.
  const [expandedMemberHandle, setExpandedMemberHandle] = useTeamState<string | null>(state.swarmId, UNFOLDED_AGENT, null);
  const [retiredOpen, setRetiredOpen] = useState(false);
  const defaultSelection = useMemo<ModelSelectionValue>(
    () => ({ agent: defaultWorkerAgent ?? null, model: defaultWorkerModel ?? null, effort: defaultWorkerEffort ?? null }),
    [defaultWorkerAgent, defaultWorkerModel, defaultWorkerEffort],
  );
  const [addFormOpen, setAddFormOpen] = useTeamState(state.swarmId, "addForm", false);
  const [newWorkerName, setNewWorkerName] = useTeamState(state.swarmId, "newName", "");
  const [newWorkerBrief, setNewWorkerBrief] = useTeamState(state.swarmId, "newBrief", "");
  const [newWorkerModelSelection, setNewWorkerModelSelection] = useTeamState(state.swarmId, "newModel", defaultSelection);
  const [newWorkerWorkspace, setNewWorkerWorkspace] = useTeamState<SwarmWorkspaceMode>(state.swarmId, "newWorkspace", defaultWorkspaceMode);
  const [newWorkerTargetToken, setNewWorkerTargetToken] = useTeamState<string>(state.swarmId, "newTarget", defaultTargetToken);
  const [newWorkerProject, setNewWorkerProject] = useTeamState(state.swarmId, "newProject", "");
  // Led on a machine without the app there is no choice, so none is sent.
  const noTargetChoice = ledElsewhere?.hasWindow === false;
  const newWorkerTarget = useMemo(() => (noTargetChoice ? undefined : parseMachineTargetToken(newWorkerTargetToken)), [noTargetChoice, newWorkerTargetToken]);
  // A machine with several projects adds no agent until it is told which one it is for.
  const machineCatalog = useMachineCatalog();
  const targetProjects = newWorkerTarget?.kind === "machine" ? (machineCatalog.machines[newWorkerTarget.hostId]?.projects ?? []) : [];
  const projectChoices = targetProjects.length > 1 ? targetProjects.filter((project) => !project.archived) : [];
  const chosenProject = (projectChoices.length === 1 ? projectChoices[0] : projectChoices.find((project) => project.projectId === newWorkerProject))?.projectId;
  const projectMissing = projectChoices.length > 1 && !chosenProject;

  useEffect(() => {
    if (addFormOpen) return;
    setNewWorkerModelSelection(defaultSelection);
    setNewWorkerWorkspace(defaultWorkspaceMode);
    setNewWorkerTargetToken(defaultTargetToken);
    setNewWorkerProject("");
  }, [
    addFormOpen,
    defaultSelection,
    defaultWorkspaceMode,
    defaultTargetToken,
  ]);
  const [addBusy, setAddBusy] = useTeamState(state.swarmId, "adding", false);
  const [switchingWorker, setSwitchingWorker] = useState<string | null>(null);
  const [switchModelSelection, setSwitchModelSelection] = useState<ModelSelectionValue>({
    agent: null,
    model: null,
    effort: null,
  });
  const [switchBusy, setSwitchBusy] = useState(false);
  const [killingWorker, setKillingWorker] = useState<string | null>(null);
  const [tryingAgain, setTryingAgain] = useState<string | null>(null);
  /** Why the last try to add, switch or stop an agent failed, and where that is said: the form, or the agent's row. */
  const [actionFailed, setActionFailed] = useTeamState<{ at: string; why: string } | null>(state.swarmId, "actionFailed", null);
  const failedAt = (at: string) => (e: unknown) => setActionFailed({ at, why: errorMessage(e).replace(/^internal: /, "") });

  const leadName = ledElsewhere?.name ?? null;
  const workerTargetOptions = useMemo(
    () =>
      leadName !== null
        ? buildSwarmTargetOptions().map((option) => (option.value === "local" ? { ...option, label: `On ${leadName}` } : option))
        : buildSwarmTargetOptions({
            machines: machineConnections.machines,
            machineStates: machineConnections.states,
            cloudOrgs: cloudCatalog.orgs,
            currentToken: newWorkerTargetToken,
          }),
    [leadName, machineConnections.machines, machineConnections.states, cloudCatalog.orgs, newWorkerTargetToken],
  );

  // Graph state (replay scrubber, pacing/speed, mentions toggles, inline worker inspector)
  const [replayIndex, setReplayIndex] = useState<number | null>(null);
  const [replayPlaying, setReplayPlaying] = useState(false);
  const [replayPacing, setReplayPacing] = useState<"even" | "realtime">("even");
  const [replaySpeed, setReplaySpeed] = useState<0.5 | 1 | 2 | 4>(1);
  const [hideInactive, setHideInactive] = useState(false);
  const [expandAllMentions, setExpandAllMentions] = useState(true);
  const [inspectedWorkerName, setInspectedWorkerName] = useState<string | null>(null);
  const graphContainerRef = useRef<HTMLDivElement>(null);
  const [graphExported, setGraphExported] = useState(false);

  // Raw JSON inspector state
  const [rawScope, setRawScope] = useState<"full" | "board" | "plan">("full");
  const [rawCopied, setRawCopied] = useState(false);

  const normalizedCurrent = normalizeHandle(currentHandle);
  const hasRunHistory = Boolean(runHistory && runHistory.length >= 2);
  const currentRunId = selectedRunId ?? state.swarmId;
  const latestRun = hasRunHistory && runHistory ? runHistory[runHistory.length - 1] : null;
  const currentRun =
    hasRunHistory && runHistory
      ? (runHistory.find((r) => r.swarmId === currentRunId) ?? latestRun)
      : null;
  const isViewingSuperseded = Boolean(
    hasRunHistory &&
      currentRun &&
      latestRun &&
      (currentRun.isSuperseded || currentRun.swarmId !== latestRun.swarmId),
  );
  const isReadOnly = Boolean(readOnly || isViewingSuperseded);
  const orderedRuns = useMemo(
    () => (hasRunHistory && runHistory ? [...runHistory].reverse() : []),
    [hasRunHistory, runHistory],
  );

  const effectiveSendMessage = isReadOnly ? undefined : onSendMessage;
  const effectiveMarkRead = isReadOnly ? undefined : onMarkRead;
  const effectiveAddWorker = isReadOnly ? undefined : onAddWorker;
  const effectiveSwitchWorkerModel = isReadOnly ? undefined : onSwitchWorkerModel;
  const effectiveKillWorker = isReadOnly ? undefined : onKillWorker;
  const effectiveApproveGate = isReadOnly ? undefined : onApproveGate;
  const effectiveRejectGate = isReadOnly ? undefined : onRejectGate;
  const effectiveStartNode = isReadOnly ? undefined : onStartNode;

  useEffect(() => {
    appliedReplyNonceRef.current = 0;
    setReplyNonce(0);
    setSwitchingWorker(null);
    setInspectedWorkerName(null);
    setSelectedTeamHandle(null);
    setReplayIndex(null);
    setReplayPlaying(false);
  }, [state.swarmId]);

  const needsPerson = useCallback(
    (w: SwarmWorker) => w.state !== "stopped" && w.state !== "killed" && !!waitingHandles?.has(normalizeHandle(w.name)),
    [waitingHandles],
  );
  const counts = useMemo(() => getSwarmStatusCounts(state), [state]);
  const needsThreadGroups = activeTab === "board" && (filtersOpen || selectedThreadId !== null);
  const threadGroups = useMemo(
    () => (needsThreadGroups ? groupMessagesByThread(state) : []),
    [needsThreadGroups, state],
  );

  const workerByHandle = useMemo(() => {
    const map = new Map<string, SwarmWorker>();
    for (const w of state.workers) {
      map.set(normalizeHandle(w.name), w);
    }
    return map;
  }, [state.workers]);

  const needsLatestMessageByWorker = activeTab === "overview" || activeTab === "members";
  const latestMessageByWorker = useMemo(() => {
    if (!needsLatestMessageByWorker) return EMPTY_WORKER_MSG_MAP;
    const map = new Map<string, SwarmMessage>();
    for (const msg of state.messages) {
      const h = normalizeHandle(msg.sender);
      const prev = map.get(h);
      if (!prev || msg.seq >= prev.seq) map.set(h, msg);
    }
    return map;
  }, [needsLatestMessageByWorker, state.messages]);

  const needsPostsByWorker = activeTab === "board" && filtersOpen;
  const postsByWorker = useMemo(() => {
    if (!needsPostsByWorker) return EMPTY_POST_COUNTS;
    const map = new Map<string, number>();
    for (const msg of state.messages) {
      const h = normalizeHandle(msg.sender);
      map.set(h, (map.get(h) ?? 0) + 1);
    }
    return map;
  }, [needsPostsByWorker, state.messages]);

  const headSeq = useMemo(
    () => state.messages.reduce((max, msg) => Math.max(max, msg.seq), state.lastReadSeq),
    [state.messages, state.lastReadSeq],
  );

  // Escape collapses expanded fullscreen state
  useEffect(() => {
    if (!isExpanded || controlledExpanded !== undefined) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") setInternalExpanded(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isExpanded, controlledExpanded]);

  // Replay playback timer on Graph tab (respects pacing mode and speed multiplier)
  useEffect(() => {
    if (!replayPlaying) return;
    const total = state.messages.length;
    if (total === 0) {
      setReplayPlaying(false);
      return;
    }
    const cur = replayIndex === null ? 0 : replayIndex;
    if (cur >= total) {
      setReplayPlaying(false);
      return;
    }
    let delayMs = 850;
    if (replayPacing === "realtime" && cur > 0 && cur < total) {
      const prevMs = Date.parse(state.messages[cur - 1]?.createdAt ?? "");
      const nextMs = Date.parse(state.messages[cur]?.createdAt ?? "");
      if (Number.isFinite(prevMs) && Number.isFinite(nextMs) && nextMs >= prevMs) {
        delayMs = Math.max(250, Math.min(2200, Math.round((nextMs - prevMs) / 20)));
      }
    }
    const scaledMs = Math.max(150, Math.round(delayMs / replaySpeed));
    const timer = window.setTimeout(() => {
      setReplayIndex((prev) => {
        const at = prev === null ? 0 : prev;
        if (at + 1 >= total) {
          setReplayPlaying(false);
          return total;
        }
        return at + 1;
      });
    }, scaledMs);
    return () => window.clearTimeout(timer);
  }, [replayPlaying, replayIndex, replayPacing, replaySpeed, state.messages]);

  // Keyboard stepping on the Graph tab (ArrowLeft / ArrowRight / Space / Home / End)
  useEffect(() => {
    if (activeTab !== "graph" || graphMode === "dag" || state.messages.length === 0) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      // Only keys pressed in the map are its own: the chat beside it scrolls with the same ones. A button keeps its Space.
      if (event.defaultPrevented || (target instanceof Element && !graphPanelRef.current?.contains(target))) return;
      if (event.key === " " && target instanceof Element && target.closest("button, a, [role=button]")) return;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      const total = state.messages.length;
      const current = replayIndex === null ? total : replayIndex;
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        setReplayPlaying(false);
        setReplayIndex(Math.max(0, current - 1));
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        setReplayPlaying(false);
        setReplayIndex(Math.min(total, current + 1));
      } else if (event.key === " ") {
        event.preventDefault();
        if (!replayPlaying && (replayIndex === null || replayIndex >= total)) {
          setReplayIndex(0);
        }
        setReplayPlaying((p) => !p);
      } else if (event.key === "Home") {
        event.preventDefault();
        setReplayPlaying(false);
        setReplayIndex(0);
      } else if (event.key === "End") {
        event.preventDefault();
        setReplayPlaying(false);
        setReplayIndex(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeTab, graphMode, replayIndex, replayPlaying, state.messages.length]);

  const handleToggleExpand = () => {
    const next = !isExpanded;
    if (controlledExpanded === undefined) setInternalExpanded(next);
    onToggleExpand?.(next);
  };

  const needsOverviewTasks = activeTab === "overview" || activeTab === "graph";
  // Track owners that posted a [done] report after the overview was last published (S1/S2 live sync).
  const ownersDoneAfterOverview = useMemo(() => {
    if (!needsOverviewTasks) return EMPTY_DONE_OWNERS;
    const done = new Set<string>();
    const cutoffMs = effectiveOverview?.updatedAt ? Date.parse(effectiveOverview.updatedAt) : Number.NaN;
    if (!Number.isFinite(cutoffMs)) return done;
    for (const msg of state.messages) {
      const msgMs = Date.parse(msg.createdAt);
      if (!Number.isFinite(msgMs) || msgMs <= cutoffMs) continue;
      if (parseDoneMarker(msg.text)) {
        done.add(normalizeHandle(msg.sender));
      }
    }
    return done;
  }, [needsOverviewTasks, effectiveOverview?.updatedAt, state.messages]);

  // Unified tasks & threads for Overview (prefers published overview, falls back to plan tasks & threads)
  const { unifiedTasks, unifiedThreads } = useMemo(() => {
    if (!needsOverviewTasks) {
      return { unifiedTasks: [] as UnifiedTask[], unifiedThreads: [] as UnifiedThread[] };
    }
    if (effectiveOverview) {
      const ov = effectiveOverview.overview;
      const taskList: UnifiedTask[] = ov.tasks.map((t: SwarmOverviewTask) => {
        let reconciled = reconcileOverviewTaskState(t.state, t.owners, workerByHandle);
        if (
          (reconciled === "active" || reconciled === "needs_you") &&
          t.owners.length > 0 &&
          t.owners.every((o) => ownersDoneAfterOverview.has(normalizeHandle(o)))
        ) {
          reconciled = "review";
        }
        return {
          id: t.id,
          title: t.title,
          owners: t.owners,
          state: reconciled,
          progress: t.progress,
          note: t.note,
        };
      });
      const taskById = new Map(taskList.map((t) => [t.id, t]));
      const assignedIds = new Set<string>();

      const threadsList: UnifiedThread[] = ov.threads.map((th) => {
        const thTasks = th.tasks
          .map((id) => taskById.get(id))
          .filter((t): t is UnifiedTask => Boolean(t));
        for (const t of thTasks) assignedIds.add(t.id);
        return {
          id: th.id,
          title: th.title,
          goal: th.goal,
          status: deriveThreadStatus(thTasks),
          tasks: thTasks,
        };
      });

      return { unifiedTasks: taskList, unifiedThreads: withOtherTasks(threadsList, taskList.filter((t) => !assignedIds.has(t.id))) };
    }

    const planList: UnifiedTask[] = (tasks ?? []).map((t) => {
      const owners = t.owner ? [t.owner] : [];
      return {
        id: t.id,
        title: t.title,
        owners,
        state: reconcileOverviewTaskState(planStatusToOverviewState(t.status), owners, workerByHandle),
        threadId: t.threadId,
      };
    });

    const threadsList: UnifiedThread[] = state.threads.map((th) => {
      const thTasks = planList.filter((t) => (t.threadId ?? "general") === th.id);
      return {
        id: th.id,
        title: th.title,
        goal: th.goal,
        status: deriveThreadStatus(thTasks, th.status),
        tasks: thTasks,
      };
    });

    const shownThreads = new Set(state.threads.map((th) => th.id));
    return { unifiedTasks: planList, unifiedThreads: withOtherTasks(threadsList, planList.filter((t) => !shownThreads.has(t.threadId ?? "general"))) };
  }, [needsOverviewTasks, effectiveOverview, tasks, state.threads, workerByHandle, ownersDoneAfterOverview]);

  // Open tasks (active, review, blocked, needs-you, or non-done tasks owned by a working
  // worker), split into Running, Needs you and Blocked groups. Never include tasks whose
  // owners are all killed, stopped, failed, or done.
  const { runningTasks, reviewTasks, needsYouTasks, blockedTasks } = useMemo(() => {
    let open = unifiedTasks.filter((t) => {
      if (t.state !== "review" && hasOnlyTerminalOwners(t.owners, workerByHandle)) return false;
      return (
        t.state === "active" ||
        t.state === "review" ||
        t.state === "blocked" ||
        t.state === "needs_you" ||
        (t.state !== "done" &&
          t.owners.some((o) => workerByHandle.get(normalizeHandle(o))?.state === "working"))
      );
    });
    if (selectedTeamHandle) {
      open = open.filter((t) =>
        t.owners.some((o) => normalizeHandle(o) === selectedTeamHandle),
      );
    }
    return {
      runningTasks: open.filter((t) => t.state !== "blocked" && t.state !== "needs_you" && t.state !== "review"),
      reviewTasks: open.filter((t) => t.state === "review"),
      needsYouTasks: open.filter((t) => t.state === "needs_you"),
      blockedTasks: open.filter((t) => t.state === "blocked"),
    };
  }, [unifiedTasks, workerByHandle, selectedTeamHandle]);

  // Agents whose own chat waits for the person, unless a task of theirs already stands under Needs you.
  const agentsNeedingYou = useMemo(() => {
    const told = new Set<string>(questionPending ? needsYouTasks.flatMap((t) => t.owners.map(normalizeHandle)) : []);
    return state.workers.filter((w) => {
      const handle = normalizeHandle(w.name);
      return needsPerson(w) && !told.has(handle) && (!selectedTeamHandle || handle === selectedTeamHandle);
    });
  }, [state.workers, needsPerson, needsYouTasks, questionPending, selectedTeamHandle]);
  const agentsAtWork = useMemo(
    () => state.workers.filter((w) => w.state === "working" && !needsPerson(w) && (!selectedTeamHandle || normalizeHandle(w.name) === selectedTeamHandle)),
    [state.workers, needsPerson, selectedTeamHandle],
  );
  /** The published overview with each task's state as this board shows it, so the map and the order of tasks say the same. */
  const overviewNow = useMemo(() => {
    if (!effectiveOverview) return null;
    const states = new Map(unifiedTasks.map((t) => [t.id, t.state]));
    const { overview: published } = effectiveOverview;
    return { ...effectiveOverview, overview: { ...published, tasks: published.tasks.map((t) => ({ ...t, state: states.get(t.id) ?? t.state })) } };
  }, [effectiveOverview, unifiedTasks]);

  const reviewCount = unifiedTasks.filter((t) => t.state === "review").length;
  const doneTasksCount = useMemo(
    () => unifiedTasks.filter((t) => t.state === "done").length,
    [unifiedTasks],
  );

  // Board filtered messages (only computed when the Messages tab is visible).
  const baseFilteredMessages = useMemo(() => {
    if (activeTab !== "board") return EMPTY_MESSAGES;
    const list = filterSwarmMessages(state, {
      query,
      mention: mentionFilter ?? undefined,
      threadId: selectedThreadId ?? undefined,
      onlyUnread,
    });
    if (!fromFilter) return list;
    const normFrom = normalizeHandle(fromFilter);
    return list.filter((m) => normalizeHandle(m.sender) === normFrom);
  }, [activeTab, state, query, fromFilter, mentionFilter, selectedThreadId, onlyUnread]);

  const visibleMessages = useMemo(() => {
    if (activeTab !== "board") return EMPTY_MESSAGES;
    if (categoryFilter === "all") return baseFilteredMessages;
    if (categoryFilter === "done") return baseFilteredMessages.filter((m) => Boolean(m.isDone));
    if (categoryFilter === "decisions") return baseFilteredMessages.filter((m) => isDecisionMessage(m));
    return baseFilteredMessages.filter((m) => getMessageMentions(m).length > 0);
  }, [activeTab, baseFilteredMessages, categoryFilter]);

  const hasActiveBoardFilters = Boolean(
    fromFilter || mentionFilter || selectedThreadId || onlyUnread || categoryFilter !== "all",
  );
  const boardFilterKey = `${query}\0${fromFilter}\0${mentionFilter ?? ""}\0${selectedThreadId ?? ""}\0${categoryFilter}\0${onlyUnread ? "1" : "0"}`;

  const clearBoardFilters = useCallback(() => {
    setQuery("");
    setFromFilter("");
    setMentionFilter(null);
    setSelectedThreadId(null);
    setCategoryFilter("all");
    setOnlyUnread(false);
  }, []);

  // Members tab filtered & grouped lists
  const visibleMembers = useMemo(
    () => filterSwarmWorkers(state.workers, memberQuery),
    [state.workers, memberQuery],
  );
  const coordinatorWorker = useMemo(
    () => visibleMembers.find((w) => normalizeHandle(w.name) === "coordinator") ?? null,
    [visibleMembers],
  );
  const nonCoordinatorMembers = useMemo(
    () => visibleMembers.filter((w) => normalizeHandle(w.name) !== "coordinator"),
    [visibleMembers],
  );
  // A row says "Needs you" whatever its agent's state is, so its group says the same.
  const needsYouMembers = useMemo(() => visibleMembers.filter(needsPerson), [visibleMembers, needsPerson]);
  const otherMembers = useMemo(
    () => nonCoordinatorMembers.filter((w) => !needsYouMembers.includes(w)),
    [nonCoordinatorMembers, needsYouMembers],
  );
  const workingMembers = useMemo(() => otherMembers.filter((w) => w.state === "working"), [otherMembers]);
  // Stuck, or free but not to be reached by what waits for it: neither is ready for more.
  const heldUpMembers = useMemo(
    () => otherMembers.filter((w) => w.state === "blocked" || ((w.state === "waiting" || w.state === "done") && !!w.heldWake)),
    [otherMembers],
  );
  const standingByMembers = useMemo(
    () => otherMembers.filter((w) => (w.state === "waiting" || w.state === "done") && !w.heldWake),
    [otherMembers],
  );
  const retiredMembers = useMemo(
    () => nonCoordinatorMembers.filter((w) => w.state === "stopped" || w.state === "killed"),
    [nonCoordinatorMembers],
  );

  // Overview "The team" featured worker
  const overviewCoordinator = useMemo(
    () =>
      state.workers.find((w) => normalizeHandle(w.name) === "coordinator") ??
      state.workers[0] ??
      null,
    [state.workers],
  );
  const overviewNonCoordWorkers = useMemo(
    () => state.workers.filter((w) => w !== overviewCoordinator),
    [state.workers, overviewCoordinator],
  );
  const tileNames = useMemo(() => tellingNames(overviewNonCoordWorkers.map((w) => normalizeHandle(w.name))), [overviewNonCoordWorkers]);
  const featuredWorker = useMemo(() => {
    if (selectedTeamHandle) {
      const found = workerByHandle.get(selectedTeamHandle);
      if (found) return found;
    }
    return overviewCoordinator;
  }, [selectedTeamHandle, workerByHandle, overviewCoordinator]);

  // Graph replay messages
  const effectiveReplayCount =
    replayIndex === null ? state.messages.length : Math.min(replayIndex, state.messages.length);
  const replayMessages = useMemo(() => {
    if (activeTab !== "graph") return EMPTY_MESSAGES;
    if (effectiveReplayCount >= state.messages.length) return state.messages;
    return state.messages.slice(0, effectiveReplayCount);
  }, [activeTab, state.messages, effectiveReplayCount]);
  const replayDuration = useMemo(
    () => (activeTab === "graph" ? formatDurationSpan(replayMessages) : ""),
    [activeTab, replayMessages],
  );

  const effectiveDag = useMemo(
    () =>
      activeTab === "graph" && graphMode === "dag"
        ? (dag ?? buildSynthesizedTaskDag(state, tasks, overviewNow))
        : null,
    [activeTab, graphMode, dag, state, tasks, overviewNow],
  );

  const inspectedWorker = useMemo(() => {
    if (!inspectedWorkerName) return null;
    return workerByHandle.get(normalizeHandle(inspectedWorkerName)) ?? null;
  }, [inspectedWorkerName, workerByHandle]);

  const inspectedWorkerMessages = useMemo(() => {
    if (!inspectedWorker) return [];
    const handle = normalizeHandle(inspectedWorker.name);
    return state.messages.filter(
      (msg) =>
        normalizeHandle(msg.sender) === handle || getMessageMentions(msg).includes(handle),
    );
  }, [inspectedWorker, state.messages]);

  // Raw tab content
  const rawFileName =
    rawScope === "board"
      ? "board.jsonl"
      : rawScope === "plan"
        ? "view.json"
        : "members.json";

  const rawJsonText = useMemo(() => {
    if (activeTab !== "raw") return "";
    if (rawScope === "board") {
      if (state.messages.length === 0) return "";
      return state.messages.map((m) => JSON.stringify(m)).join("\n");
    }
    if (rawScope === "plan") {
      return JSON.stringify(
        {
          swarmId: state.swarmId,
          title: state.title,
          overview: effectiveOverview,
          tasks: tasks ?? [],
          threads: state.threads,
        },
        null,
        2,
      );
    }
    const membersData = rawPayload ?? {
      swarmId: state.swarmId,
      title: state.title,
      lastReadSeq: state.lastReadSeq,
      workers: state.workers,
      threads: state.threads,
      overview: effectiveOverview,
      hostStats: effectiveHostStats,
      tasks: tasks ?? [],
    };
    return JSON.stringify(membersData, null, 2);
  }, [activeTab, rawScope, rawPayload, state, effectiveOverview, effectiveHostStats, tasks]);

  const rawSizeLabel = useMemo(
    () => activeTab === "raw" ? formatBytesSize(rawJsonText) : "",
    [activeTab, rawJsonText],
  );

  // Actions
  const effectiveSendMessageRef = useRef(effectiveSendMessage);
  effectiveSendMessageRef.current = effectiveSendMessage;

  const openComposerWithReply = useCallback(
    (targetReply: SwarmMessage) => {
      setComposerOpen(true);
      setActiveTab("board");
      setReplyTo(targetReply);
      setReplyNonce((n) => n + 1);
    },
    [setComposerOpen, setReplyTo],
  );

  const handleComposerSend = useCallback(
    (draft: SwarmMessageDraft) => effectiveSendMessageRef.current?.(draft),
    [],
  );

  const handleComposerSent = useCallback(() => {
    setScrollToEndNonce((n) => n + 1);
  }, []);

  const handleCancelReply = useCallback(() => {
    setReplyTo(null);
    appliedReplyNonceRef.current = 0;
  }, [setReplyTo]);

  const handleCloseComposer = useCallback(() => {
    setComposerOpen(false);
    setReplyTo(null);
  }, [setComposerOpen, setReplyTo]);

  const handleToggleFromFilter = useCallback((senderHandle: string) => {
    setFromFilter((prev) => (prev === senderHandle ? "" : senderHandle));
  }, []);

  const handleToggleMentionFilter = useCallback((handle: string) => {
    setMentionFilter((prev) => (prev === handle ? null : handle));
  }, []);

  const handleSelectChannelQuery = useCallback((channelToken: string) => {
    setQuery(channelToken);
  }, []);

  const handleToggleExpandMessage = useCallback((seq: number) => {
    setExpandedMessages((prev) => ({
      ...prev,
      [seq]: !prev[seq],
    }));
  }, []);

  const handleAddWorkerSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const name = newWorkerName.trim();
    const brief = newWorkerBrief.trim();
    if (!name || !brief || projectMissing || !effectiveAddWorker) return;
    setAddBusy(true);
    setActionFailed(null);
    try {
      await effectiveAddWorker({
        name,
        brief,
        ...(newWorkerModelSelection.agent ? { agent: newWorkerModelSelection.agent } : {}),
        model: newWorkerModelSelection.model?.trim() || undefined,
        ...(newWorkerModelSelection.effort ? { effort: newWorkerModelSelection.effort } : {}),
        workspaceMode: newWorkerWorkspace,
        ...(newWorkerTarget ? { machineTarget: newWorkerTarget } : {}),
        ...(chosenProject ? { project: chosenProject } : {}),
      });
      setNewWorkerName("");
      setNewWorkerBrief("");
      setNewWorkerModelSelection({
        agent: defaultWorkerAgent ?? null,
        model: defaultWorkerModel ?? null,
        effort: defaultWorkerEffort ?? null,
      });
      setNewWorkerWorkspace(defaultWorkspaceMode);
      setNewWorkerTargetToken(defaultTargetToken);
      setAddFormOpen(false);
    } catch (e) {
      failedAt(ADD_FORM)(e);
    } finally {
      setAddBusy(false);
    }
  };

  const closeAddForm = () => {
    setAddFormOpen(false);
    setActionFailed(null);
  };

  const handleSwitchModelSubmit = async (workerName: string) => {
    const nextModel = switchModelSelection.model?.trim();
    if (!nextModel || !effectiveSwitchWorkerModel) return;
    setSwitchBusy(true);
    setActionFailed(null);
    try {
      if (switchModelSelection.agent || switchModelSelection.effort) {
        await effectiveSwitchWorkerModel(workerName, nextModel, {
          agent: switchModelSelection.agent,
          effort: switchModelSelection.effort,
        });
      } else {
        await effectiveSwitchWorkerModel(workerName, nextModel);
      }
      setSwitchingWorker(null);
      setSwitchModelSelection({ agent: null, model: null, effort: null });
    } catch (e) {
      failedAt(normalizeHandle(workerName))(e);
    } finally {
      setSwitchBusy(false);
    }
  };

  const handleKillWorker = async (workerName: string) => {
    if (!effectiveKillWorker) return;
    const yes = await confirmInApp({ title: `Stop @${workerName}?`, body: "It ends its turn now and takes no more work. What it changed stays.", action: "Stop agent", destructive: true });
    if (!yes) return;
    setKillingWorker(workerName);
    setActionFailed(null);
    try {
      await effectiveKillWorker(workerName);
    } catch (e) {
      failedAt(normalizeHandle(workerName))(e);
    } finally {
      setKillingWorker(null);
    }
  };

  const handleCopyRaw = async () => {
    await copyText(rawJsonText);
    setRawCopied(true);
    window.setTimeout(() => setRawCopied(false), 1600);
  };

  const handleExportGraphSvg = () => {
    if (graphMode === "dag") return;
    const svg = graphContainerRef.current?.querySelector("svg");
    if (!svg) return;
    const serialized = new XMLSerializer().serializeToString(svg);
    const markup = serialized.startsWith("<?xml")
      ? serialized
      : `<?xml version="1.0" encoding="UTF-8"?>\n${serialized}`;
    if (onExportGraphSvg) {
      onExportGraphSvg(markup, graphMode);
    } else if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
      const blob = new Blob([markup], { type: "image/svg+xml;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${state.swarmId || "swarm"}-${graphMode}.svg`;
      a.click();
      URL.revokeObjectURL(url);
    }
    setGraphExported(true);
    window.setTimeout(() => setGraphExported(false), 1600);
  };

  const handleSelectWorkerAction = (worker: SwarmWorker) => {
    if (inlineWorkerInspector) {
      const handle = normalizeHandle(worker.name);
      setInspectedWorkerName((prev) => (prev === handle ? null : handle));
    }
    onSelectWorker?.(worker);
  };

  const renderOverviewTaskRow = (
    task: UnifiedTask,
    group: "running" | "review" | "needs-you" | "blocked",
  ) => {
    const primaryOwner = task.owners[0];
    const ownerWorker = primaryOwner
      ? workerByHandle.get(normalizeHandle(primaryOwner))
      : undefined;
    return (
      <li
        key={`${group}-${task.id}`}
        className="flex items-start gap-2.5 py-2"
      >
        <div className="mt-0.5">
          <TaskStatusDot state={task.state} questionPending={questionPending} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="min-w-0 flex-1 truncate text-body font-medium text-foreground">
              {task.title}
            </span>
            {primaryOwner && (
              <MiniWorkerChip
                handle={primaryOwner}
                state={ownerWorker?.state}
                onClick={() => {
                  if (ownerWorker) handleSelectWorkerAction(ownerWorker);
                }}
              />
            )}
          </div>
          {task.note && (
            <p className="mt-0.5 truncate text-support text-muted-foreground">{task.note}</p>
          )}
        </div>
      </li>
    );
  };

  /** An agent in the list of what goes on, where no task speaks for it. */
  const renderOverviewAgentRow = (w: SwarmWorker, taskState: SwarmOverviewTaskState, note?: string) => (
    <li key={`agent-${w.id}`} data-testid={`swarm-overview-agent-${normalizeHandle(w.name)}`} className="flex items-start gap-2.5 py-2">
      <div className="mt-0.5">
        <TaskStatusDot state={taskState} questionPending />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-body font-medium text-foreground">
            {w.ownedSlice || w.role || `@${w.name}`}
          </span>
          <MiniWorkerChip
            handle={w.name}
            state={w.state}
            onClick={() => (taskState === "needs_you" && onOpenWorkerTab && w.tabId ? onOpenWorkerTab(w) : handleSelectWorkerAction(w))}
          />
        </div>
        {note && <p className="mt-0.5 truncate text-support text-muted-foreground">{note}</p>}
      </div>
    </li>
  );

  const isThreadExpanded = (th: UnifiedThread) => {
    if (threadOpenMap[th.id] !== undefined) return threadOpenMap[th.id];
    return th.status !== "done";
  };

  const updatedText = effectiveOverview?.updatedAt
    ? overviewUpdatedText(effectiveOverview.updatedAt, now)
    : null;

  const hostErrorCount = effectiveHostStats
    ? Array.isArray(effectiveHostStats.errors)
      ? effectiveHostStats.errors.length
      : effectiveHostStats.errors
    : 0;

  const handleTryAgain = async (worker: SwarmWorker) => {
    const handle = normalizeHandle(worker.name);
    setActionFailed(null);
    setTryingAgain(handle);
    try {
      await effectiveSendMessage?.({ text: `@${handle} ${TRY_AGAIN}`, mentions: [handle] });
    } catch (e) {
      failedAt(handle)(e);
    } finally {
      setTryingAgain(null);
    }
  };

  const renderMemberRow = (worker: SwarmWorker, isCoord = false) => {
    const handle = normalizeHandle(worker.name);
    const effectiveModel = getWorkerEffectiveModel(worker);
    const catalogMatch = effectiveModel
      ? modelCatalog.find(
          (m) =>
            m.id === effectiveModel &&
            (!worker.agent || m.harness.toLowerCase() === worker.agent.toLowerCase()),
        ) ?? modelCatalog.find((m) => m.id === effectiveModel)
      : undefined;
    const workerAgent =
      worker.agent?.trim().toLowerCase() || catalogMatch?.harness.toLowerCase() || null;
    const providerLabel = workerAgent ? agentName(workerAgent) : null;
    const modelLabelText = catalogMatch?.label ?? effectiveModel;
    const providerModelDisplay =
      providerLabel && modelLabelText
        ? `${providerLabel} · ${modelLabelText}`
        : modelLabelText || providerLabel || "";
    const place = workerPlace(worker, machineConnections);
    const held = worker.state === "working" || worker.state === "killed" ? null : worker.heldWake;
    const telemetry = getWorkerTelemetry(worker);
    const wsMode = getWorkerWorkspaceMode(worker);
    const latestMsg = latestMessageByWorker.get(handle);
    const isExpandedRow = expandedMemberHandle === handle;
    const isSwitching = switchingWorker === handle;
    const isKilling = killingWorker === handle;

    const metaParts: string[] = [];
    if (telemetry.turns !== undefined) {
      metaParts.push(`${telemetry.turns} ${telemetry.turns === 1 ? "turn" : "turns"}`);
    }
    if (telemetry.steps !== undefined) {
      metaParts.push(`${telemetry.steps} ${telemetry.steps === 1 ? "step" : "steps"}`);
    }
    if (telemetry.tokens !== undefined) {
      let tokStr = `${formatNumberWithCommas(telemetry.tokens)} tokens`;
      if (
        telemetry.inputTokens !== undefined &&
        telemetry.outputTokens !== undefined &&
        telemetry.cachedTokens !== undefined
      ) {
        tokStr += ` (${formatNumberWithCommas(telemetry.inputTokens)} in / ${formatNumberWithCommas(telemetry.outputTokens)} out / ${formatNumberWithCommas(telemetry.cachedTokens)} cached)`;
      }
      metaParts.push(tokStr);
    } else if (!isCoord && wsMode && wsMode !== "inherit") {
      metaParts.push(WORKSPACE_MODE_LABEL[wsMode]);
    }

    const snippet = latestMsg
      ? getCachedMessageRenderData(latestMsg).summaryInfo.summary
      : telemetry.brief || worker.ownedSlice || "";

    return (
      <div
        key={worker.id}
        data-testid={`swarm-member-row-${handle}`}
        className={cn(
          "rounded-xl px-2.5 py-2.5 -mx-2.5 transition-colors hover:bg-well/45",
          (worker.state === "stopped" || worker.state === "killed") && "opacity-70",
        )}
      >
        <div
          role="button"
          tabIndex={0}
          aria-expanded={isExpandedRow}
          // Only unfolds: what can be done with the agent is in the row, and must stay in sight.
          onClick={() => setExpandedMemberHandle((prev) => (prev === handle ? null : handle))}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setExpandedMemberHandle((prev) => (prev === handle ? null : handle));
            }
          }}
          className="flex cursor-pointer items-start gap-3 text-left"
        >
          <div className="relative mt-0.5 shrink-0">
            <SwarmMascotAvatar
              name={worker.name}
              state={worker.state}
              isCoordinator={isCoord}
              size={44}
              className="rounded-xl"
            />
            {worker.state === "working" && worker.limitUntil == null && !waitingHandles?.has(handle) && (
              <StatusPinwheel
                state="working"
                decorative
                data-testid={`swarm-worker-pulse-${handle}`}
                className="absolute -right-0.5 -bottom-0.5 size-3 rounded-full bg-background"
              />
            )}
            {worker.state === "blocked" && (
              <span
                aria-hidden
                className={cn("absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full ring-2 ring-background", worker.couldNotFinish ? "bg-destructive" : "bg-muted-foreground")}
              />
            )}
          </div>

          <div className="min-w-0 flex-1">
            <div className="flex items-baseline gap-2 min-w-0">
              <span className="shrink-0 text-body font-semibold text-foreground">
                @{worker.name}
              </span>
              <span className="min-w-0 flex-1 truncate text-support text-muted-foreground">
                {isCoord ? worker.role || "Main agent" : worker.ownedSlice || worker.role || ""}
              </span>
            </div>

            <div className="mt-1 flex flex-wrap items-center gap-1.5 text-support text-muted-foreground">
              {(workerAgent || providerModelDisplay) && (
                <span className="inline-flex items-center gap-1 text-foreground">
                  {workerAgent && (
                    <AgentMark id={workerAgent} brand decorative className="size-3 shrink-0" />
                  )}
                  <span>{providerModelDisplay}</span>
                </span>
              )}
              {worker.effort && (
                <span
                  data-testid={`swarm-worker-effort-${handle}`}
                  className=""
                >
                  {formatModelEffortLabel(worker.effort)}
                </span>
              )}
              {/* This computer is where agents run unless said: only another place is named here. */}
              {place && <span data-testid={`swarm-worker-target-${handle}`}>{place}</span>}
              {waitingHandles?.has(handle) && <StateWord tone="attention">Needs you</StateWord>}
              {worker.couldNotFinish && !isCoord && (
                <span data-testid={`swarm-worker-gave-up-${handle}`}><StateWord tone="failed">{workerWord(worker)}</StateWord></span>
              )}
              {worker.limitUntil != null && worker.state !== "killed" && (
                <span data-testid={`swarm-worker-limit-${handle}`}>
                  <StateWord tone="attention">{`Waits for its limit, goes on at ${limitTime(worker.limitUntil)}`}</StateWord>
                </span>
              )}
              {held && (
                <span data-testid={`swarm-worker-held-${handle}`} title={`Since ${formatMessageTime(held.since)}`} className="inline-flex items-center gap-1.5">
                  <StateWord tone={held.reason === "undelivered" ? "failed" : held.reason === "signedOut" ? "attention" : "neutral"}>
                    {HELD_WORDS[held.reason]}
                  </StateWord>
                  {held.unread > 0 && <span className="tabular-nums">{held.unread} {held.unread === 1 ? "message" : "messages"} unread</span>}
                </span>
              )}
              {metaParts.length > 0 && (
                <span className="tabular-nums">
                  {metaParts.join(", ")}
                </span>
              )}
            </div>

            {snippet && (
              <p
                className={cn(
                  "mt-1 text-body leading-relaxed",
                  isCoord || worker.state === "working"
                    ? "line-clamp-2 text-foreground/85"
                    : "truncate text-muted-foreground",
                )}
              >
                {snippet}
              </p>
            )}
          </div>
        </div>

        {/* In sight without unfolding: it is what the row asks for. */}
        {worker.couldNotFinish && !isCoord && effectiveSendMessage && (
          <div className="mt-2 ml-14 flex flex-wrap items-center gap-2">
            <Button size="xs" variant="secondary" data-testid={`swarm-try-again-${handle}`} disabled={tryingAgain === handle} onClick={() => void handleTryAgain(worker)}>
              Try again
            </Button>
            {actionFailed?.at === handle && !isExpandedRow && <p role="alert" className="text-body text-destructive">{actionFailed.why}</p>}
          </div>
        )}

        {/* Subtle on-click action row (Switch model / Filter posts / Kill) */}
        {isExpandedRow && (
          <div
            data-testid={`swarm-member-actions-${handle}`}
            className="mt-2.5 ml-14 flex flex-wrap items-center gap-1.5 border-t border-hairline/70 pt-2"
          >
            {wsMode && (
              <span
                data-testid={`swarm-worker-workspace-${handle}`}
                className="text-support text-muted-foreground"
              >
                {WORKSPACE_MODE_LABEL[wsMode]}
              </span>
            )}
            <span className="text-support text-muted-foreground">
              {place ?? (ledElsewhere ? `On ${ledElsewhere.name}` : "On this computer")}
            </span>

            <span className="flex-1" />

            <button
              type="button"
              onClick={() => {
                setFromFilter(handle);
                setActiveTab("board");
              }}
              className="inline-flex h-6 items-center rounded-md px-2 text-body font-medium text-muted-foreground transition-colors hover:bg-well hover:text-foreground"
            >
              Show its messages
            </button>

            {onOpenWorkerTab && worker.tabId && (
              <button
                type="button"
                data-testid={`swarm-open-tab-btn-${handle}`}
                onClick={() => onOpenWorkerTab(worker)}
                className="inline-flex h-6 items-center rounded-md px-2 text-body font-medium text-muted-foreground transition-colors hover:bg-well hover:text-foreground"
              >
                Open its tab
              </button>
            )}

            {effectiveSwitchWorkerModel && worker.state !== "killed" && !isSwitching && (
              <button
                type="button"
                data-testid={`swarm-switch-model-btn-${handle}`}
                onClick={() => {
                  setSwitchingWorker(handle);
                  setSwitchModelSelection({
                    agent: workerAgent,
                    model: effectiveModel || null,
                    effort: worker.effort ?? null,
                  });
                }}
                className="inline-flex h-6 items-center rounded-md px-2 text-body font-medium text-muted-foreground transition-colors hover:bg-well hover:text-foreground"
              >
                Switch model
              </button>
            )}

            {effectiveKillWorker && !isCoord && worker.state !== "killed" && (
              <button
                type="button"
                data-testid={`swarm-kill-worker-btn-${handle}`}
                disabled={isKilling}
                onClick={() => void handleKillWorker(worker.name)}
                className="inline-flex h-6 items-center gap-1 rounded-md px-2 text-body font-medium text-destructive/85 transition-colors hover:bg-destructive/10 hover:text-destructive disabled:opacity-50"
              >
                <Trash2 aria-hidden className="size-3" />
                {isKilling ? "Stopping…" : "Stop agent"}
              </button>
            )}

            {isSwitching && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleSwitchModelSubmit(worker.name);
                }}
                className="mt-1.5 flex w-full items-center gap-1.5"
              >
                <div className="min-w-0 flex-1">
                  <ModelSelectionDialog
                    compact
                    allowInherit={false}
                    label={`Target model for ${worker.name}`}
                    placeholder="Select target model…"
                    testId={`swarm-switch-model-picker-${handle}`}
                    value={switchModelSelection}
                    onChange={setSwitchModelSelection}
                  />
                </div>
                <Button
                  type="submit"
                  size="xs"
                  disabled={switchBusy || !switchModelSelection.model?.trim()}
                  data-testid={`swarm-switch-model-save-${handle}`}
                >
                  Save
                </Button>
                <button
                  type="button"
                  aria-label="Cancel"
                  onClick={() => {
                    setSwitchingWorker(null);
                    setActionFailed(null);
                  }}
                  className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-well hover:text-foreground"
                >
                  <X aria-hidden className="size-3.5" />
                </button>
              </form>
            )}
            {actionFailed?.at === handle && <p role="alert" className="w-full text-body text-destructive">{actionFailed.why}</p>}
          </div>
        )}
      </div>
    );
  };

  return (
    <div
      data-testid="swarm-board-view"
      data-expanded={isExpanded ? "true" : "false"}
      data-readonly={isReadOnly ? "true" : "false"}
      className={cn(
        "@container flex h-full min-h-0 min-w-0 flex-col overflow-x-hidden bg-background text-foreground",
        isExpanded && "fixed inset-3 z-(--z-dialog) overflow-hidden rounded-2xl border border-hairline shadow-elevated",
        className,
      )}
    >
      <header className="min-w-0 shrink-0 bg-background">
        <div className="mx-auto flex w-full min-w-0 max-w-[760px] items-center justify-between gap-3 px-4 pt-3 pb-1">
          <h2 className="min-w-0 flex-1 truncate text-body font-semibold tracking-tight text-foreground" title={effectiveOverview?.overview.goal?.title || state.title || undefined}>
            {effectiveOverview?.overview.goal?.title || state.title || "Team"}
          </h2>
          <div className="flex shrink-0 items-center gap-1">
            <span data-testid="swarm-live-indicator" className="me-1 inline-flex">
              <StateWord tone={isLive && !isReadOnly ? "done" : "neutral"}>{isReadOnly ? "Earlier run" : isLive ? "Live" : "Not live"}</StateWord>
            </span>
            {!hideExpandToggle && (
                <WithTooltip label={isExpanded ? "Make smaller" : "Fill the window"}>
                  <Button variant="ghost" size="icon-xs" data-testid="swarm-expand-toggle" onClick={handleToggleExpand} aria-label={isExpanded ? "Make smaller" : "Fill the window"}>
                  {isExpanded ? <Minimize2 aria-hidden /> : <Maximize2 aria-hidden />}
                </Button>
                </WithTooltip>
            )}
            <DropdownMenu>
              <DropdownMenuTrigger asChild><Button variant="ghost" size="icon-xs" aria-label="More about this team" data-testid="swarm-more"><EllipsisVertical aria-hidden /></Button></DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem data-testid="swarm-tab-raw" onSelect={() => setActiveTab("raw")}>Show raw data</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>

        {/* Compact Multi-Run History Switcher (Task 1 / Task 2 / Task N) */}
        {hasRunHistory && (
          <div
            data-testid="swarm-run-history-bar"
            className="mx-auto flex h-7 w-full min-w-0 max-w-[760px] items-center justify-between gap-2 px-4"
          >
            <div
              role="group"
              aria-label="Runs of this team"
              className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto scrollbar-none"
            >
              {orderedRuns.map((run) => {
                const isSelected = run.swarmId === currentRunId;
                const statusLabel = run.isSuperseded
                  ? "Earlier"
                  : run.isLive
                    ? "Live"
                    : "Latest";
                const label = `Run ${run.runNumber}, ${statusLabel.toLowerCase()}`;
                return (
                  <button
                    key={run.swarmId}
                    type="button"
                    data-testid={`swarm-run-option-${run.swarmId}`}
                    aria-pressed={isSelected}
                    title={run.title || label}
                    onClick={() => onSelectRun?.(run.swarmId)}
                    className={cn(
                      "inline-flex h-5 max-w-44 min-w-0 shrink-0 items-center gap-1 rounded-sm px-2 text-dense transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                      isSelected
                        ? "bg-foreground font-medium text-background"
                        : run.isSuperseded
                          ? "border border-hairline bg-transparent text-muted-foreground hover:bg-well/70 hover:text-foreground"
                          : "bg-well text-foreground hover:bg-well/80",
                    )}
                  >
                    {run.isLive && !run.isSuperseded && (
                      <span
                        aria-hidden
                        className={cn(
                          "size-1.5 shrink-0 rounded-full",
                          isSelected ? "bg-background" : "bg-add",
                        )}
                      />
                    )}
                    <span className="min-w-0 truncate">{label}</span>
                  </button>
                );
              })}
            </div>

            {isViewingSuperseded && latestRun && onSelectRun && (
              <button
                type="button"
                data-testid="swarm-jump-to-latest"
                onClick={() => onSelectRun(latestRun.swarmId)}
                className="inline-flex h-5 shrink-0 items-center gap-1 rounded-sm bg-accent/15 px-2 text-body font-medium text-accent transition-colors hover:bg-accent/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
              >
                <span className="truncate">Go to the latest</span>
              </button>
            )}
          </div>
        )}

        {/* What the team is doing, what it says, who is in it, and how it hangs together. The raw data is in the menu. */}
        <nav
          role="tablist"
          aria-label="Team views"
          aria-orientation="horizontal"
          onKeyDown={(event) => {
            if (event.metaKey || event.ctrlKey || event.altKey) return;
            const tabs = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')];
            const currentTab = (event.target as HTMLElement | null)?.closest<HTMLElement>('[role="tab"]');
            const at = currentTab ? tabs.indexOf(currentTab) : -1;
            if (at < 0) return;
            const nextIdx =
              event.key === "ArrowRight"
                ? (at + 1) % tabs.length
                : event.key === "ArrowLeft"
                  ? (at - 1 + tabs.length) % tabs.length
                  : event.key === "Home"
                    ? 0
                    : event.key === "End"
                      ? tabs.length - 1
                      : null;
            if (nextIdx === null) return;
            event.preventDefault();
            tabs[nextIdx]?.focus();
            tabs[nextIdx]?.click();
          }}
          className="mx-auto flex w-full min-w-0 max-w-[760px] items-center gap-4 overflow-x-auto px-4 shadow-[inset_0_-1px_0_var(--hairline)] scrollbar-none"
        >
          {(
            [
              { id: "overview", label: "Overview", count: null },
              { id: "board", label: "Messages", count: counts.unreadMessages > 0 ? counts.unreadMessages : null },
              { id: "members", label: "Agents", count: null },
              { id: "graph", label: "Map", count: null },
            ] as const
          ).map((tab) => {
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                tabIndex={active || (activeTab === "raw" && tab.id === "overview") ? 0 : -1}
                data-testid={`swarm-tab-${tab.id}`}
                onClick={() => setActiveTab(tab.id)}
                className={cn(
                  "relative inline-flex h-8 shrink-0 items-center gap-1.5 rounded-t-md border-b-2 px-1 text-body font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50",
                  active
                    ? "border-foreground text-foreground"
                    : "border-transparent text-muted-foreground hover:text-foreground",
                )}
              >
                <span>{tab.label}</span>
                {/* The one number that changes what someone does next: messages not read yet. */}
                {tab.count !== null && (
                  <span aria-label={`${tab.count} unread`} className="font-normal tabular-nums text-info">
                    {tab.count}
                  </span>
                )}
              </button>
            );
          })}
        </nav>
      </header>

      {/* ================================================================= */}
      {/* TAB 1: OVERVIEW (Default — single column matching 04_swarm_overview_tab.png) */}
      {/* ================================================================= */}
      {activeTab === "overview" && (
        <div
          role="tabpanel"
          data-testid="swarm-overview-panel"
          className="min-h-0 flex-1 overflow-y-auto scrollbar-thin"
        >
          <div className="mx-auto flex max-w-[760px] flex-col gap-7 px-4 pt-5 pb-10">
            {(effectiveOverview?.overview.goal?.line || updatedText) && (
              <p data-testid="swarm-overview-goal" className="text-body text-muted-foreground">
                {effectiveOverview?.overview.goal?.line && <span className="text-foreground">{effectiveOverview.overview.goal.line} </span>}
                {updatedText && (
                  <span data-testid="swarm-overview-updated" title={`${effectiveOverview!.updatedAt}, revision ${effectiveOverview!.revision}`} className="text-support tabular-nums">
                    {updatedText}
                  </span>
                )}
              </p>
            )}

            {/* What waits on the person comes first. Shown only while a
                question or approval is really pending; otherwise the same tasks wait for the person's go. */}
            {((needsYouTasks.length > 0 && questionPending) || agentsNeedingYou.length > 0) && (
              <section
                data-testid="swarm-overview-needs-you"
                className="min-w-0"
              >
                <div className="flex items-center gap-2">
                  <h3 className="text-body font-medium text-warning">Needs you</h3>
                  <span
                    data-testid="swarm-overview-needs-you-count"
                    className="text-support tabular-nums text-muted-foreground"
                  >
                    {(questionPending ? needsYouTasks.length : 0) + agentsNeedingYou.length}
                  </span>
                </div>
                <ul className="mt-1 flex flex-col">
                  {questionPending && needsYouTasks.map((task) => renderOverviewTaskRow(task, "needs-you"))}
                  {agentsNeedingYou.map((w) => renderOverviewAgentRow(w, "needs_you", "Its chat waits for your answer"))}
                </ul>
              </section>
            )}

            {needsYouTasks.length > 0 && !questionPending && (
              <section
                data-testid="swarm-overview-waiting-go"
                className="min-w-0"
              >
                <div className="flex items-center gap-2">
                  <h3 className="text-body font-medium text-foreground">Waiting for your go</h3>
                  <span
                    data-testid="swarm-overview-waiting-go-count"
                    className="text-support tabular-nums text-muted-foreground"
                  >
                    {needsYouTasks.length}
                  </span>
                </div>
                <ul className="mt-1 flex flex-col">
                  {needsYouTasks.map((task) => renderOverviewTaskRow(task, "needs-you"))}
                </ul>
              </section>
            )}

            {/* Held up by another agent, not by the person. */}
            {blockedTasks.length > 0 && (
              <section
                data-testid="swarm-overview-blocked"
                className="min-w-0"
              >
                <div className="flex items-center gap-2">
                  <h3 className="text-body font-medium text-foreground">Held up</h3>
                  <span
                    data-testid="swarm-overview-blocked-count"
                    className="text-support tabular-nums text-muted-foreground"
                  >
                    {blockedTasks.length}
                  </span>
                </div>
                <ul className="mt-1 flex flex-col">
                  {blockedTasks.map((task) => renderOverviewTaskRow(task, "blocked"))}
                </ul>
              </section>
            )}

            {/* What is being worked on. */}
            {(runningTasks.length > 0 || agentsAtWork.length > 0) && (
              <section
                data-testid="swarm-overview-running"
                className="min-w-0"
              >
                <div className="flex items-center gap-2">
                  <h3 className="text-body font-medium text-foreground">Working</h3>
                  <span
                    data-testid="swarm-overview-running-count"
                    className="text-support tabular-nums text-muted-foreground"
                  >
                    {runningTasks.length > 0 ? runningTasks.length : agentsAtWork.length}
                  </span>
                </div>

                {runningTasks.length > 0 ? (
                  <ul className="mt-1 flex flex-col">
                    {runningTasks.map((task) => renderOverviewTaskRow(task, "running"))}
                  </ul>
                ) : (
                  <ul className="mt-1 flex flex-col">
                    {agentsAtWork.map((w) => {
                      const latest = latestMessageByWorker.get(normalizeHandle(w.name));
                      return renderOverviewAgentRow(w, "active", latest ? getCachedMessageRenderData(latest).summaryInfo.summary : undefined);
                    })}
                  </ul>
                )}
              </section>
            )}

            {/* Reported as finished, not yet accepted by the main agent. */}
            {reviewTasks.length > 0 && (
              <section data-testid="swarm-overview-review" className="min-w-0">
                <div className="flex items-center gap-2">
                  <h3 className="text-body font-medium text-foreground">To review</h3>
                  <span className="text-support tabular-nums text-muted-foreground">{reviewTasks.length}</span>
                </div>
                <ul className="mt-1 flex flex-col">
                  {reviewTasks.map((task) => renderOverviewTaskRow(task, "review"))}
                </ul>
              </section>
            )}

            {/* Every task, under the goal it serves, with how far they are. */}
            {(unifiedThreads.length > 0 || unifiedTasks.length === 0) && (
              <section className="min-w-0">
                <div data-testid="swarm-overview-progress" className="mb-1 flex items-center gap-2">
                  <h3 className="text-body font-medium text-foreground">All tasks</h3>
                  {unifiedTasks.length > 0 && <>
                    <span className="text-support tabular-nums text-muted-foreground">{doneTasksCount} of {unifiedTasks.length} done{reviewCount > 0 ? `, ${reviewCount} to review` : ""}</span>
                    <ProgressDonut done={doneTasksCount} total={unifiedTasks.length} />
                  </>}
                </div>
                {unifiedTasks.length === 0 && (
                  <p data-testid="swarm-overview-empty" className="text-support text-muted-foreground">
                    The main agent has not listed any tasks yet. They show up here as it plans.
                  </p>
                )}
                {unifiedThreads.map((th) => {
                  const open = isThreadExpanded(th);
                  // A thread waits on the person only while a question or approval is really pending.
                  const shown: ThreadStatus | "waiting_go" =
                    th.status === "needs_you" && !questionPending ? "waiting_go" : th.status;
                  const thDone = th.tasks.filter((t) => t.state === "done").length;
                  const thTotal = th.tasks.length;
                  const statusLabel =
                    shown === "done"
                      ? "Done"
                      : shown === "blocked"
                        ? th.tasks.some((t) => t.state === "failed") ? "Failed" : "Held up"
                        : shown === "needs_you"
                          ? "Needs you"
                          : shown === "waiting_go"
                            ? "Waiting for your go"
                            : shown === "running"
                              ? "Working"
                              : shown === "review"
                                ? "To review"
                                : "Waiting";

                  // Failed work rolls a thread up to blocked; its mark says which of the two it is.
                  const threadGlyph: PinwheelState | null =
                    shown === "done"
                      ? "done"
                      : shown === "blocked"
                        ? th.tasks.some((t) => t.state === "failed")
                          ? "failed"
                          : "stopped"
                        : shown === "running"
                          ? "working"
                          : shown === "needs_you"
                            ? "needs-you"
                            : shown === "review"
                              ? "subagent"
                              : null;

                  const statusTextTone =
                    shown === "needs_you"
                      ? "text-warning"
                      : shown === "blocked" && th.tasks.some((t) => t.state === "failed")
                        ? "text-destructive"
                        : "text-muted-foreground";

                  return (
                    <div
                      key={th.id}
                      data-testid={`swarm-overview-thread-${th.id}`}
                      className="min-w-0 py-1"
                    >
                      <button
                        type="button"
                        aria-expanded={open}
                        onClick={() =>
                          setThreadOpenMap((prev) => ({ ...prev, [th.id]: !open }))
                        }
                        className="-mx-2 flex w-[calc(100%+1rem)] items-center gap-2 rounded-lg px-2 py-1.5 text-left outline-none hover:bg-(--control) focus-visible:ring-2 focus-visible:ring-ring/45"
                      >
                        {threadGlyph ? (
                          <StatusPinwheel state={threadGlyph} decorative className="size-3" />
                        ) : (
                          <span
                            aria-hidden
                            className="inline-block size-3 shrink-0 rounded-full border border-dashed border-muted-foreground/60"
                          />
                        )}
                        <span className="min-w-0 truncate text-body text-foreground">
                          {th.title}
                        </span>
                        <span className={cn("shrink-0 text-body", statusTextTone)}>
                          {statusLabel}
                        </span>

                        <span className="ml-auto inline-flex shrink-0 items-center gap-2">
                          {thTotal > 0 && (
                            <>
                              <span className="text-support tabular-nums text-muted-foreground">
                                {thDone} of {thTotal}
                              </span>
                            </>
                          )}
                          {open ? (
                            <ChevronDown aria-hidden className="size-3.5 text-muted-foreground" />
                          ) : (
                            <ChevronRight aria-hidden className="size-3.5 text-muted-foreground" />
                          )}
                        </span>
                      </button>

                      {open && th.tasks.length > 0 && (
                        <ul className="ms-5 mt-1 mb-2 flex flex-col gap-2">
                          {th.tasks.map((task) => {
                            const primaryOwner = task.owners[0];
                            const ownerWorker = primaryOwner
                              ? workerByHandle.get(normalizeHandle(primaryOwner))
                              : undefined;
                            return (
                              <li
                                key={task.id}
                                data-testid={`swarm-overview-task-${task.id}`}
                                data-task-state={task.state ?? "unspecified"}
                                className="flex items-center gap-2 text-body"
                              >
                                <TaskStatusDot state={task.state} questionPending={questionPending} />
                                <div className="min-w-0 flex-1">
                                  <span
                                    className={cn(
                                      "block truncate",
                                      task.state === "done"
                                        ? "text-muted-foreground"
                                        : "text-foreground/90",
                                    )}
                                  >
                                    {task.title}
                                  </span>
                                  {task.note && (
                                    <span className="block truncate text-support text-muted-foreground">
                                      {task.note}
                                    </span>
                                  )}
                                </div>
                                {task.progress && task.progress.total > 0 && (
                                  <span className="font-mono text-code tabular-nums text-muted-foreground">
                                    {task.progress.done}/{task.progress.total}
                                  </span>
                                )}
                                {primaryOwner && (
                                  <MiniWorkerChip
                                    handle={primaryOwner}
                                    state={ownerWorker?.state}
                                    onClick={() => {
                                      if (ownerWorker) handleSelectWorkerAction(ownerWorker);
                                    }}
                                  />
                                )}
                              </li>
                            );
                          })}
                        </ul>
                      )}

                      {open && th.tasks.length === 0 && th.goal && (
                        <p className="mt-2 ml-4 border-t border-hairline/75 pt-2 text-support text-muted-foreground">
                          {th.goal}
                        </p>
                      )}
                    </div>
                  );
                })}
              </section>
            )}

            {effectiveHostStats && effectiveHostStats.toolEvents > 0 && (
              <p data-testid="swarm-host-stats" className="-mt-4 text-support tabular-nums text-muted-foreground">
                {effectiveHostStats.toolEvents} tool calls so far
                {effectiveHostStats.toolFailures > 0 && <span data-testid="swarm-host-tool-failures">, {effectiveHostStats.toolFailures} failed</span>}
                {hostErrorCount > 0 && <span data-testid="swarm-host-errors" className="text-destructive">, {hostErrorCount} {hostErrorCount === 1 ? "error" : "errors"}</span>}.
              </p>
            )}

            {/* The team Section */}
            {state.workers.length > 0 && (
              <section data-testid="swarm-overview-team" className="space-y-2.5 pt-2">
                <h3 className="text-body font-medium text-foreground">The team</h3>

                {featuredWorker && (
                  <button
                    type="button"
                    data-testid="swarm-team-featured"
                    onClick={() => {
                      setExpandedMemberHandle(normalizeHandle(featuredWorker.name));
                      setActiveTab("members");
                    }}
                    className="tx-piece-card flex w-full items-center gap-3 rounded-xl p-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/45"
                  >
                    <SwarmMascotAvatar
                      name={featuredWorker.name}
                      state={featuredWorker.state}
                      isCoordinator={normalizeHandle(featuredWorker.name) === "coordinator"}
                      size={56}
                      className="rounded-xl"
                    />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-body font-semibold text-foreground">
                        {normalizeHandle(featuredWorker.name) === "coordinator"
                          ? "Main agent"
                          : `@${featuredWorker.name}`}
                      </p>
                      <p className="mt-0.5 truncate text-support text-muted-foreground">
                        {(() => {
                          const latest = latestMessageByWorker.get(
                            normalizeHandle(featuredWorker.name),
                          );
                          if (latest) return getCachedMessageRenderData(latest).summaryInfo.summary;
                          return (
                            featuredWorker.ownedSlice ||
                            featuredWorker.role ||
                            getWorkerEffectiveModel(featuredWorker) ||
                            "Standing by"
                          );
                        })()}
                      </p>
                    </div>
                  </button>
                )}

                {/* Horizontal square worker avatar tile strip */}
                <div className="flex flex-wrap items-start gap-2.5">
                  <button
                    type="button"
                    data-testid="swarm-team-tile-all"
                    onClick={() => setSelectedTeamHandle(null)}
                    className="group flex w-12 flex-col items-center gap-1"
                  >
                    <SwarmAllAvatar
                      size={44}
                      className={cn(
                        "rounded-xl transition-shadow",
                        selectedTeamHandle === null
                          ? "ring-2 ring-foreground"
                          : "group-hover:ring-2 group-hover:ring-foreground/25",
                      )}
                    />
                    <span
                      className={cn(
                        "max-w-full truncate text-body",
                        selectedTeamHandle === null
                          ? "font-medium text-foreground"
                          : "text-muted-foreground",
                      )}
                    >
                      All
                    </span>
                  </button>

                  {overviewNonCoordWorkers.map((worker, index) => {
                    const handle = normalizeHandle(worker.name);
                    const selected = selectedTeamHandle === handle;
                    return (
                      <button
                        key={worker.id}
                        type="button"
                        data-testid={`swarm-worker-card-${handle}`}
                        aria-label={`@${handle}, ${needsPerson(worker) ? "Needs you" : workerWord(worker)}`}
                        aria-pressed={selected}
                        title={`@${handle}`}
                        onClick={() => setSelectedTeamHandle((prev) => (prev === handle ? null : handle))}
                        className="group relative flex w-14 flex-col items-center gap-1 rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-ring/45"
                      >
                        <div className="relative">
                          <SwarmMascotAvatar
                            name={worker.name}
                            state={worker.state}
                            size={44}
                            className={cn(
                              "rounded-xl transition-shadow",
                              selected
                                ? "ring-2 ring-foreground"
                                : "group-hover:ring-2 group-hover:ring-foreground/25",
                            )}
                          />
                          {((worker.state === "working" && worker.limitUntil == null) || needsPerson(worker)) && (
                            <StatusPinwheel
                              state={needsPerson(worker) ? "needs-you" : "working"}
                              decorative
                              data-testid={`swarm-worker-pulse-${handle}`}
                              className="absolute -top-0.5 -right-0.5 size-3 rounded-full bg-background"
                            />
                          )}
                          {worker.state === "blocked" && !needsPerson(worker) && (
                            <span
                              aria-hidden
                              className="absolute -top-0.5 -right-0.5 size-2.5 rounded-full bg-muted-foreground ring-2 ring-background"
                            />
                          )}
                        </div>
                        <span
                          className={cn(
                            "max-w-full truncate text-body",
                            selected
                              ? "font-medium text-foreground"
                              : "text-muted-foreground",
                          )}
                        >
                          {tileNames[index]}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </section>
            )}
          </div>
        </div>
      )}

      {/* ================================================================= */}
      {/* TAB 2: BOARD (Full-width single column — 02 & 03 screenshots)      */}
      {/* ================================================================= */}
      {activeTab === "board" && (
        <div
          role="tabpanel"
          data-testid="swarm-board-tab-panel"
          className="flex min-h-0 flex-1 flex-col"
        >
          {/* Sticky Top Search + Filter Popover Bar */}
          <div className="shrink-0 bg-background">
            <div className="mx-auto flex max-w-[760px] flex-col gap-2 px-4 pt-3 pb-2">
              <div className="flex items-center gap-1.5">
                <label className="tx-field flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg px-3 text-muted-foreground">
                  <Search aria-hidden className="size-3.5 shrink-0" />
                  <input
                    type="search"
                    data-testid="swarm-search-input"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="Search messages"
                    aria-label="Search messages"
                    className="min-w-0 flex-1 bg-transparent text-body text-foreground outline-none placeholder:text-faint"
                  />
                  {query && (
                    <button
                      type="button"
                      onClick={() => setQuery("")}
                      aria-label="Clear search"
                      className="text-muted-foreground hover:text-foreground"
                    >
                      <X aria-hidden className="size-3.5" />
                    </button>
                  )}
                </label>

                <button
                  type="button"
                  data-testid="swarm-filter-toggle"
                  aria-expanded={filtersOpen}
                  aria-label="Filter messages"
                  title="Filter"
                  onClick={() => setFiltersOpen((v) => !v)}
                  className={cn(
                    "relative inline-flex size-8 shrink-0 items-center justify-center rounded-lg transition-colors",
                    filtersOpen
                      ? "bg-well text-foreground"
                      : "text-muted-foreground hover:bg-well/70 hover:text-foreground",
                  )}
                >
                  <ListFilter aria-hidden className="size-4" />
                  {hasActiveBoardFilters && (
                    <span
                      aria-hidden
                      className="absolute top-1.5 right-1.5 size-1.5 rounded-full bg-accent ring-2 ring-background"
                    />
                  )}
                </button>

                {effectiveSendMessage && (
                  <button
                    type="button"
                    data-testid="swarm-compose-toggle"
                    aria-expanded={composerOpen}
                    aria-label="Write to the team"
                    title="Write to the team"
                    onClick={() => {
                      setComposerOpen((v) => {
                        const next = !v;
                        if (!next) setReplyTo(null);
                        return next;
                      });
                    }}
                    className={cn(
                      "inline-flex size-8 shrink-0 items-center justify-center rounded-lg transition-colors",
                      composerOpen
                        ? "bg-well text-foreground"
                        : "text-muted-foreground hover:bg-well/70 hover:text-foreground",
                    )}
                  >
                    <SquarePen aria-hidden className="size-3.5" />
                  </button>
                )}
              </div>

              {effectiveMarkRead && counts.unreadMessages > 0 && (
                <div className="flex items-center justify-between gap-2 text-support text-muted-foreground">
                  <span className="tabular-nums">{counts.unreadMessages} unread</span>
                  <Button type="button" size="xs" variant="ghost" data-testid="swarm-mark-read" onClick={() => effectiveMarkRead(headSeq)}>
                    Mark as read
                  </Button>
                </div>
              )}

              {/* Collapsible Filter Panel (matches 03_swarm_board_filters.png) */}
              {filtersOpen && (
                <div
                  data-testid="swarm-filters-panel"
                  className="flex flex-col gap-2 pt-0.5 pb-1"
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    <select
                      data-testid="swarm-filter-from"
                      aria-label="Filter by sender"
                      value={fromFilter}
                      onChange={(e) => setFromFilter(e.target.value)}
                      className={cn(
                        "h-7 rounded-md bg-transparent px-2 text-body outline-none transition-colors hover:bg-well/70",
                        fromFilter ? "bg-well text-foreground" : "text-muted-foreground",
                      )}
                    >
                      <option value="">From anyone</option>
                      {state.workers.map((w) => {
                        const h = normalizeHandle(w.name);
                        return (
                          <option key={w.id} value={h}>
                            From @{h}
                          </option>
                        );
                      })}
                    </select>

                    <select
                      data-testid="swarm-filter-to"
                      aria-label="Filter by recipient"
                      value={mentionFilter ?? ""}
                      onChange={(e) => setMentionFilter(e.target.value || null)}
                      className={cn(
                        "h-7 rounded-md bg-transparent px-2 text-body outline-none transition-colors hover:bg-well/70",
                        mentionFilter ? "bg-well text-foreground" : "text-muted-foreground",
                      )}
                    >
                      <option value="">To anyone</option>
                      <option value="all">@all</option>
                      {state.workers.map((w) => {
                        const h = normalizeHandle(w.name);
                        return (
                          <option key={w.id} value={h}>
                            To @{h}
                          </option>
                        );
                      })}
                    </select>

                    <select
                      data-testid="swarm-filter-category"
                      aria-label="Filter by type"
                      value={onlyUnread ? "unread" : categoryFilter}
                      onChange={(e) => {
                        const val = e.target.value;
                        if (val === "unread") {
                          setOnlyUnread(true);
                          setCategoryFilter("all");
                        } else {
                          setOnlyUnread(false);
                          setCategoryFilter(val as SwarmBoardCategoryFilter);
                        }
                      }}
                      className={cn(
                        "h-7 rounded-md bg-transparent px-2 text-body outline-none transition-colors hover:bg-well/70",
                        onlyUnread || categoryFilter !== "all"
                          ? "bg-well text-foreground"
                          : "text-muted-foreground",
                      )}
                    >
                      <option value="all">All types</option>
                      <option value="mentions">Mentions</option>
                      <option value="done">Done</option>
                      <option value="decisions">Decisions</option>
                      <option value="unread">Unread</option>
                    </select>

                    {threadGroups.length > 1 && (
                      <select
                        data-testid="swarm-filter-thread"
                        aria-label="Filter by thread"
                        value={selectedThreadId ?? ""}
                        onChange={(e) => setSelectedThreadId(e.target.value || null)}
                        className={cn(
                          "h-7 max-w-44 truncate rounded-md bg-transparent px-2 text-body outline-none transition-colors hover:bg-well/70",
                          selectedThreadId ? "bg-well text-foreground" : "text-muted-foreground",
                        )}
                      >
                        <option value="">All threads</option>
                        {threadGroups.map((g) => (
                          <option key={g.thread.id} value={g.thread.id}>
                            {g.thread.title}
                          </option>
                        ))}
                      </select>
                    )}

                    <label className="ml-auto inline-flex cursor-pointer items-center gap-1.5 text-body text-muted-foreground select-none">
                      <button
                        type="button"
                        role="switch"
                        aria-checked={autoFollow}
                        onClick={() => setAutoFollow((v) => !v)}
                        className={cn(
                          "relative inline-flex h-3.5 w-6 items-center rounded-full transition-colors",
                          autoFollow ? "bg-foreground/80" : "bg-well",
                        )}
                      >
                        <span
                          className={cn(
                            "inline-block size-2.5 rounded-full bg-background transition-transform",
                            autoFollow ? "translate-x-3" : "translate-x-0.5",
                          )}
                        />
                      </button>
                      <span>Follow new messages</span>
                    </label>
                  </div>

                  {/* Member count pills row (matches 03_swarm_board_filters.png) */}
                  <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 scrollbar-thin">
                    {state.workers.map((w) => {
                      const handle = normalizeHandle(w.name);
                      const postCount = postsByWorker.get(handle) ?? 0;
                      const isActive = fromFilter === handle;
                      const isSelf = handle === normalizedCurrent;
                      return (
                        <button
                          key={w.id}
                          type="button"
                          data-testid={`swarm-member-filter-${handle}`}
                          aria-pressed={isActive}
                          onClick={() => setFromFilter((prev) => (prev === handle ? "" : handle))}
                          className={cn(
                            "inline-flex h-6 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-dense transition-colors",
                            isActive
                              ? "bg-foreground text-background font-medium"
                              : fromFilter
                                ? "border border-hairline text-muted-foreground hover:text-foreground"
                                : "bg-well text-foreground hover:bg-well/80",
                          )}
                        >
                          <span>{isSelf ? `${handle} (you)` : handle}</span>
                          <span
                            className={cn(
                              "tabular-nums",
                              isActive ? "text-background/75" : "text-muted-foreground",
                            )}
                          >
                            {postCount}
                          </span>
                        </button>
                      );
                    })}

                    {hasActiveBoardFilters && (
                      <button
                        type="button"
                        data-testid="swarm-clear-filters"
                        onClick={clearBoardFilters}
                        className="inline-flex h-6 shrink-0 items-center rounded-md px-2 text-support text-muted-foreground hover:text-foreground"
                      >
                        Clear all
                      </button>
                    )}
                  </div>
                </div>
              )}

              {/* Active mention chip indicator when clicked inline while filter panel is closed */}
              {!filtersOpen && (mentionFilter || fromFilter || selectedThreadId) && (
                <div
                  data-testid="active-mention-filter"
                  className="flex flex-wrap items-center gap-1.5 text-support text-muted-foreground"
                >
                  <span>Filtered:</span>
                  {fromFilter && (
                    <span className="rounded-md bg-well px-2 py-0.5 font-mono text-foreground">
                      from @{fromFilter}
                    </span>
                  )}
                  {mentionFilter && (
                    <span className="rounded-md bg-well px-2 py-0.5 font-mono text-foreground">
                      @{mentionFilter}
                    </span>
                  )}
                  {selectedThreadId && (
                    <span className="rounded-md bg-well px-2 py-0.5 text-foreground">
                      {threadGroups.find((g) => g.thread.id === selectedThreadId)?.thread.title ??
                        selectedThreadId}
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={clearBoardFilters}
                    className="text-muted-foreground hover:text-foreground underline"
                  >
                    Clear
                  </button>
                </div>
              )}

              {/* On-Demand Compact Composer (ONLY shown when toggled or replying) */}
              {effectiveSendMessage && (composerOpen || replyTo) && (
                <SwarmComposer
                  swarmId={state.swarmId}
                  workers={state.workers}
                  replyTo={replyTo}
                  replyNonce={replyNonce}
                  appliedReplyNonceRef={appliedReplyNonceRef}
                  selectedThreadId={selectedThreadId}
                  onSendMessage={handleComposerSend}
                  onSent={handleComposerSent}
                  onCancelReply={handleCancelReply}
                  onClose={handleCloseComposer}
                />
              )}
            </div>
          </div>

          {/* Full-Width Single-Column Borderless Message Feed */}
          <SwarmMessageFeed
            swarmId={state.swarmId}
            messages={visibleMessages}
            workerByHandle={workerByHandle}
            expandedMessages={expandedMessages}
            canReply={Boolean(effectiveSendMessage)}
            autoFollow={autoFollow}
            hasActiveFilters={hasActiveBoardFilters || Boolean(query.trim())}
            filterKey={boardFilterKey}
            scrollToEndNonce={scrollToEndNonce}
            earlierCount={state.earlierMessages ?? 0}
            onLoadEarlier={onLoadEarlier}
            loadingEarlier={loadingEarlier}
            earlierError={earlierError}
            onClearFilters={clearBoardFilters}
            onToggleFrom={handleToggleFromFilter}
            onToggleMention={handleToggleMentionFilter}
            onSelectChannel={handleSelectChannelQuery}
            onReply={openComposerWithReply}
            onToggleExpand={handleToggleExpandMessage}
          />
        </div>
      )}

      {/* ================================================================= */}
      {/* TAB 3: MEMBERS (Full-width single column — 05_swarm_members_tab.png) */}
      {/* ================================================================= */}
      {activeTab === "members" && (
        <div
          role="tabpanel"
          data-testid="swarm-members-table"
          className="min-h-0 flex-1 overflow-y-auto scrollbar-thin"
        >
          <div className="mx-auto flex max-w-[760px] flex-col px-4 py-3 pb-8">
            {/* Search agents + quiet + Add Worker trigger */}
            <div className="mb-3 flex items-center gap-1.5">
              <label className="tx-field flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg px-3 text-muted-foreground">
                <Search aria-hidden className="size-3.5 shrink-0" />
                <input
                  type="search"
                  data-testid="swarm-members-search"
                  value={memberQuery}
                  onChange={(e) => setMemberQuery(e.target.value)}
                  placeholder="Search agents"
                  aria-label="Search agents"
                  className="min-w-0 flex-1 bg-transparent text-body text-foreground outline-none placeholder:text-muted-foreground"
                />
                {memberQuery && (
                  <button
                    type="button"
                    onClick={() => setMemberQuery("")}
                    aria-label="Clear member search"
                    className="text-muted-foreground hover:text-foreground"
                  >
                    <X aria-hidden className="size-3.5" />
                  </button>
                )}
              </label>

              {effectiveAddWorker && (
                <button
                  type="button"
                  data-testid="swarm-add-worker-toggle"
                  aria-expanded={addFormOpen}
                  aria-label="Add agent"
                  title="Add agent"
                  onClick={() => {
                    setAddFormOpen((v) => !v);
                    setActionFailed(null);
                  }}
                  className={cn(
                    "inline-flex size-8 shrink-0 items-center justify-center rounded-lg transition-colors",
                    addFormOpen
                      ? "bg-well text-foreground"
                      : "text-muted-foreground hover:bg-well/70 hover:text-foreground",
                  )}
                >
                  <Plus aria-hidden className="size-4" />
                </button>
              )}
            </div>

            {/* Inline Add Worker Form (collapsed until '+' clicked) */}
            {effectiveAddWorker && addFormOpen && (
              <form
                onSubmit={handleAddWorkerSubmit}
                data-testid="swarm-add-worker-form"
                className="tx-notice tx-unfold mb-4 space-y-3 rounded-xl p-4"
              >
                <div className="flex items-center justify-between">
                  <span className="text-body font-semibold text-foreground">Add an agent</span>
                  <button
                    type="button"
                    onClick={closeAddForm}
                    className="text-muted-foreground hover:text-foreground"
                  >
                    <X aria-hidden className="size-3.5" />
                  </button>
                </div>

                <div className="grid grid-cols-1 gap-2 @[520px]:grid-cols-2">
                  <input
                    type="text"
                    required
                    data-testid="swarm-add-worker-name"
                    value={newWorkerName}
                    onChange={(e) => setNewWorkerName(e.target.value)}
                    placeholder="Name, such as reviewer"
                    className="tx-field h-8 rounded-lg bg-transparent px-2.5 text-body text-foreground outline-none"
                  />
                  <ModelSelectionDialog
                    compact
                    label="Model"
                    placeholder="Same model as the main agent"
                    inheritLabel="Same as the main agent"
                    testId="swarm-add-worker-model"
                    value={newWorkerModelSelection}
                    onChange={setNewWorkerModelSelection}
                  />
                  <select
                    data-testid="swarm-add-worker-workspace"
                    aria-label="Where it works"
                    value={newWorkerWorkspace}
                    onChange={(e) => setNewWorkerWorkspace(e.target.value as SwarmWorkspaceMode)}
                    className="tx-field h-8 rounded-lg bg-transparent px-2.5 text-body text-foreground outline-none"
                  >
                    <option value="inherit">{WORKSPACE_MODE_LABEL.inherit}</option>
                    <option value="share">{WORKSPACE_MODE_LABEL.share}</option>
                    <option value="branch">{WORKSPACE_MODE_LABEL.branch}</option>
                  </select>
                  {noTargetChoice ? (
                    <p data-testid="swarm-add-worker-place" className="flex min-h-8 items-center text-support text-muted-foreground">
                      Runs on {ledElsewhere?.name}, where this team is led.
                    </p>
                  ) : (
                  <select
                    data-testid="swarm-add-worker-target"
                    aria-label="Which machine it runs on"
                    value={newWorkerTargetToken}
                    onChange={(e) => {
                      setNewWorkerTargetToken(e.target.value);
                      setNewWorkerProject("");
                    }}
                    className="tx-field h-8 rounded-lg bg-transparent px-2.5 text-body text-foreground outline-none"
                  >
                    {workerTargetOptions
                      .filter((o) => o.group === "builtin")
                      .map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    {workerTargetOptions.some((o) => o.group === "machine") && (
                      <optgroup label="Paired machines">
                        {workerTargetOptions
                          .filter((o) => o.group === "machine")
                          .map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                      </optgroup>
                    )}
                    {workerTargetOptions.some((o) => o.group === "cloud") && (
                      <optgroup label="Cloud VMs">
                        {workerTargetOptions
                          .filter((o) => o.group === "cloud")
                          .map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                      </optgroup>
                    )}
                    {workerTargetOptions
                      .filter((o) => o.group === "custom")
                      .map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                  </select>
                  )}
                  {projectChoices.length > 1 && (
                    <select
                      required
                      data-testid="swarm-add-worker-project"
                      aria-label="Project"
                      value={chosenProject ?? ""}
                      onChange={(e) => setNewWorkerProject(e.target.value)}
                      className="tx-field h-8 rounded-lg bg-transparent px-2.5 text-body text-foreground outline-none"
                    >
                      <option value="" disabled>
                        Project
                      </option>
                      {projectChoices.map((project) => (
                        <option key={project.projectId} value={project.projectId}>
                          {project.name}
                        </option>
                      ))}
                    </select>
                  )}
                </div>

                <textarea
                  required
                  rows={2}
                  data-testid="swarm-add-worker-brief"
                  value={newWorkerBrief}
                  onChange={(e) => setNewWorkerBrief(e.target.value)}
                  placeholder="What it should do, and how you know it is done"
                  className="tx-field w-full resize-none rounded-lg bg-transparent px-2.5 py-2 text-body text-foreground outline-none"
                />

                {actionFailed?.at === ADD_FORM && <p role="alert" className="text-body text-destructive">{actionFailed.why}</p>}
                <div className="flex justify-end gap-1.5">
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={closeAddForm}
                  >
                    Cancel
                  </Button>
                  <Button
                    type="submit"
                    size="xs"
                    disabled={addBusy || !newWorkerName.trim() || !newWorkerBrief.trim() || projectMissing}
                    data-testid="swarm-add-worker-submit"
                  >
                    {addBusy ? "Adding…" : "Add agent"}
                  </Button>
                </div>
              </form>
            )}

            {/* Coordinator Featured Row */}
            {coordinatorWorker && !needsYouMembers.includes(coordinatorWorker) && (
              <div className="mb-3 border-b border-hairline pb-2">
                {renderMemberRow(coordinatorWorker, true)}
              </div>
            )}

            {/* NEEDS YOU N */}
            {needsYouMembers.length > 0 && (
              <section className="mb-3.5">
                <h3 className="mb-1 flex items-center gap-1.5 text-body font-medium text-muted-foreground">
                  <span>Needs you</span>
                  <span className="font-normal tabular-nums text-faint">
                    {needsYouMembers.length}
                  </span>
                </h3>
                <div className="flex flex-col">
                  {needsYouMembers.map((w) => renderMemberRow(w, w === coordinatorWorker))}
                </div>
              </section>
            )}

            {/* WORKING N */}
            {workingMembers.length > 0 && (
              <section className="mb-3.5">
                <h3 className="mb-1 flex items-center gap-1.5 text-body font-medium text-muted-foreground">
                  <span>Working</span>
                  <span className="font-normal tabular-nums text-faint">
                    {workingMembers.length}
                  </span>
                </h3>
                <div className="flex flex-col">
                  {workingMembers.map((w) => renderMemberRow(w, false))}
                </div>
              </section>
            )}

            {/* HELD UP N */}
            {heldUpMembers.length > 0 && (
              <section className="mb-3.5">
                <h3 className="mb-1 flex items-center gap-1.5 text-body font-medium text-muted-foreground">
                  <span>Held up</span>
                  <span className="font-normal tabular-nums text-faint">
                    {heldUpMembers.length}
                  </span>
                </h3>
                <div className="flex flex-col">
                  {heldUpMembers.map((w) => renderMemberRow(w, false))}
                </div>
              </section>
            )}

            {/* STANDING BY N */}
            {standingByMembers.length > 0 && (
              <section className="mb-3.5">
                <h3 className="mb-1 flex items-center gap-1.5 text-body font-medium text-muted-foreground">
                  <span>Ready for more</span>
                  <span className="font-normal tabular-nums text-faint">
                    {standingByMembers.length}
                  </span>
                </h3>
                <div className="flex flex-col">
                  {standingByMembers.map((w) => renderMemberRow(w, false))}
                </div>
              </section>
            )}

            {/* RETIRED N (Collapsible) */}
            {retiredMembers.length > 0 && (
              <section className="mt-1 border-t border-hairline pt-2.5">
                <button
                  type="button"
                  aria-expanded={retiredOpen}
                  onClick={() => setRetiredOpen((v) => !v)}
                  className="flex w-full items-center gap-1.5 text-body font-medium text-muted-foreground hover:text-foreground"
                >
                  <span>Stopped</span>
                  <span className="font-normal tabular-nums text-faint">
                    {retiredMembers.length}
                  </span>
                  <ChevronDown
                    aria-hidden
                    className={cn(
                      "ml-auto size-3.5 transition-transform",
                      retiredOpen && "rotate-180",
                    )}
                  />
                </button>
                {retiredOpen && (
                  <div className="mt-1 flex flex-col">
                    {retiredMembers.map((w) => renderMemberRow(w, false))}
                  </div>
                )}
              </section>
            )}

            {visibleMembers.length === 0 && (
              <p className="py-12 text-center text-support text-muted-foreground">
                No agent matches &ldquo;{memberQuery}&rdquo;.
              </p>
            )}
          </div>
        </div>
      )}

      {/* ================================================================= */}
      {/* TAB 4: GRAPH (Hive | Mentions | DAG — 06 & 09 screenshots)         */}
      {/* ================================================================= */}
      {activeTab === "graph" && (
        <div
          role="tabpanel"
          data-testid="swarm-graph-panel"
          ref={graphPanelRef}
          tabIndex={-1}
          className="min-h-0 flex-1 overflow-y-auto outline-none scrollbar-thin"
        >
          <div className="mx-auto flex h-full max-w-[760px] flex-col gap-2.5 px-4 py-3 pb-8">
            {/* Replay Scrubber Row (Hive & Mentions) */}
            {graphMode !== "dag" && (
              <div className="flex items-center gap-1.5">
                <div className="inline-flex items-center gap-0.5 text-muted-foreground">
                  <button
                    type="button"
                    aria-label="Jump to start"
                    title="Jump to start"
                    disabled={state.messages.length === 0}
                    onClick={() => {
                      setReplayPlaying(false);
                      setReplayIndex(0);
                    }}
                    className="inline-flex size-7 items-center justify-center rounded-md hover:bg-well hover:text-foreground disabled:opacity-35"
                  >
                    <SkipBack aria-hidden className="size-3.5" />
                  </button>
                  <button
                    type="button"
                    aria-label="Previous message"
                    title="Previous message (←)"
                    disabled={effectiveReplayCount <= 0}
                    onClick={() => {
                      setReplayPlaying(false);
                      setReplayIndex(Math.max(0, effectiveReplayCount - 1));
                    }}
                    className="inline-flex size-7 items-center justify-center rounded-md hover:bg-well hover:text-foreground disabled:opacity-35"
                  >
                    <ChevronLeft aria-hidden className="size-3.5" />
                  </button>
                  <button
                    type="button"
                    aria-label={replayPlaying ? "Pause replay" : "Play replay"}
                    title={replayPlaying ? "Pause" : "Play"}
                    disabled={state.messages.length === 0}
                    onClick={() => {
                      if (!replayPlaying && (replayIndex === null || replayIndex >= state.messages.length)) {
                        setReplayIndex(0);
                      }
                      setReplayPlaying((p) => !p);
                    }}
                    className="inline-flex size-7 items-center justify-center rounded-md bg-well text-foreground hover:bg-well/80 disabled:opacity-35"
                  >
                    {replayPlaying ? (
                      <Pause aria-hidden className="size-3.5" />
                    ) : (
                      <Play aria-hidden className="size-3.5" />
                    )}
                  </button>
                  <button
                    type="button"
                    aria-label="Next message"
                    title="Next message (→)"
                    disabled={effectiveReplayCount >= state.messages.length}
                    onClick={() => {
                      setReplayPlaying(false);
                      const next = Math.min(state.messages.length, effectiveReplayCount + 1);
                      setReplayIndex(next);
                    }}
                    className="inline-flex size-7 items-center justify-center rounded-md hover:bg-well hover:text-foreground disabled:opacity-35"
                  >
                    <ChevronRight aria-hidden className="size-3.5" />
                  </button>
                </div>

                <input
                  type="range"
                  aria-label="Replay position"
                  min={0}
                  max={state.messages.length > 0 ? state.messages.length : 1}
                  value={state.messages.length > 0 ? effectiveReplayCount : replayIndex === null ? 1 : 0}
                  disabled={state.messages.length === 0}
                  onChange={(e) => {
                    setReplayPlaying(false);
                    const val = Number(e.target.value);
                    setReplayIndex(val >= state.messages.length ? null : val);
                  }}
                  className="h-1 min-w-0 flex-1 cursor-pointer accent-foreground disabled:cursor-default disabled:opacity-60"
                />

                <button
                  type="button"
                  onClick={() => {
                    setReplayPlaying(false);
                    setReplayIndex(null);
                  }}
                  className={cn(
                    "inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full px-2 text-dense transition-colors",
                    replayIndex === null
                      ? "text-foreground font-medium"
                      : "text-muted-foreground hover:bg-well hover:text-foreground",
                  )}
                >
                  <span
                    aria-hidden
                    className={cn(
                      "size-1.5 rounded-full",
                      replayIndex === null ? "bg-add" : "bg-faint",
                    )}
                  />
                  Live
                </button>
              </div>
            )}

            {/* Sub-toolbar: Post span / replay telemetry + Pacing & Speed + Hive | Mentions | DAG + Export */}
            <div className="flex flex-wrap items-center gap-2 text-support text-muted-foreground">
              {replayIndex !== null ? (
                <span data-testid="swarm-replay-telemetry" className="min-w-0 truncate tabular-nums">
                  {(() => {
                    const total = state.messages.length;
                    const last = replayMessages[replayMessages.length - 1];
                    const first = state.messages[0];
                    if (!last || effectiveReplayCount === 0) {
                      return (
                        <>
                          <strong className="font-medium text-foreground">0</strong> of {total}
                        </>
                      );
                    }
                    const firstMs = first ? Date.parse(first.createdAt) : Number.NaN;
                    const lastMs = Date.parse(last.createdAt);
                    let elapsed = "+0s";
                    if (Number.isFinite(firstMs) && Number.isFinite(lastMs) && lastMs >= firstMs) {
                      const secs = Math.floor((lastMs - firstMs) / 1000);
                      if (secs < 60) elapsed = `+${secs}s`;
                      else if (secs < 3600) {
                        const m = Math.floor(secs / 60);
                        const s = secs % 60;
                        elapsed = `+${m}m ${String(s).padStart(2, "0")}s`;
                      } else {
                        const h = Math.floor(secs / 3600);
                        const m = Math.floor((secs % 3600) / 60);
                        elapsed = `+${h}h ${String(m).padStart(2, "0")}m`;
                      }
                    }
                    const stamp = Number.isFinite(lastMs)
                      ? new Date(lastMs).toLocaleString(undefined, {
                          month: "short",
                          day: "numeric",
                          hour: "numeric",
                          minute: "2-digit",
                        })
                      : "";
                    return (
                      <>
                        <strong className="font-medium text-foreground">
                          {effectiveReplayCount}
                        </strong>{" "}
                        of {total} · #{last.seq}
                        {stamp ? ` at ${stamp}` : ""} ({elapsed})
                      </>
                    );
                  })()}
                </span>
              ) : (
                <span data-testid="swarm-replay-telemetry" className="tabular-nums">
                  <strong className="font-medium text-foreground">
                    {effectiveReplayCount} {effectiveReplayCount === 1 ? "message" : "messages"}
                  </strong>
                  {replayDuration ? ` ${replayDuration}` : ""}
                </span>
              )}

              <span className="flex-1" />

              {graphMode !== "dag" && (
                <div className="inline-flex items-center gap-1.5">
                  <select
                    aria-label="Replay pacing"
                    value={replayPacing}
                    onChange={(e) => setReplayPacing(e.target.value as "even" | "realtime")}
                    className="h-6 rounded-md bg-transparent px-1.5 text-body text-muted-foreground outline-none transition-colors hover:bg-well hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
                  >
                    <option value="even">Even steps</option>
                    <option value="realtime">As it happened</option>
                  </select>
                  <select
                    aria-label="Replay speed"
                    value={String(replaySpeed)}
                    onChange={(e) => setReplaySpeed(Number(e.target.value) as 0.5 | 1 | 2 | 4)}
                    className="h-6 rounded-md bg-transparent px-1.5 text-body tabular-nums text-muted-foreground outline-none transition-colors hover:bg-well hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
                  >
                    <option value="0.5">0.5×</option>
                    <option value="1">1×</option>
                    <option value="2">2×</option>
                    <option value="4">4×</option>
                  </select>
                </div>
              )}

              <div
                role="group"
                aria-label="Map of"
                className="inline-flex items-center gap-0.5 rounded-lg bg-well/80 p-0.5"
              >
                {(
                  [
                    { id: "hive", label: "Team" },
                    { id: "mentions", label: "Who talks to whom" },
                    { id: "dag", label: "Order of tasks" },
                  ] as const
                ).map((mode) => {
                  const active = graphMode === mode.id;
                  return (
                    <button
                      key={mode.id}
                      type="button"
                      data-testid={`swarm-graph-mode-${mode.id}`}
                      aria-pressed={active}
                      onClick={() => setGraphMode(mode.id)}
                      className={cn(
                        "h-6 rounded-md px-2.5 text-body font-medium transition-colors",
                        active
                          ? "bg-background text-foreground shadow-surface"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {mode.label}
                    </button>
                  );
                })}
              </div>

              {graphMode === "mentions" && (
                <>
                  <label className="inline-flex cursor-pointer items-center gap-1.5 select-none">
                    <input
                      type="checkbox"
                      checked={hideInactive}
                      onChange={(e) => setHideInactive(e.target.checked)}
                      className="accent-foreground"
                    />
                    <span>Only agents that wrote</span>
                  </label>
                  <label className="inline-flex cursor-pointer items-center gap-1.5 select-none">
                    <input
                      type="checkbox"
                      checked={expandAllMentions}
                      onChange={(e) => setExpandAllMentions(e.target.checked)}
                      className="accent-foreground"
                    />
                    <span>Draw @all to everyone</span>
                  </label>
                </>
              )}

              {graphMode !== "dag" && (
                <button
                  type="button"
                  data-testid="swarm-graph-export"
                  onClick={handleExportGraphSvg}
                  className="inline-flex h-6 items-center gap-1 rounded-md px-2 text-body text-muted-foreground transition-colors hover:bg-well hover:text-foreground"
                >
                  {graphExported ? (
                    <Check aria-hidden className="size-3 text-add" />
                  ) : (
                    <Download aria-hidden className="size-3" />
                  )}
                  <span>{graphExported ? "Saved" : "Save as picture"}</span>
                </button>
              )}
            </div>

            {/* Graph Canvas */}
            <div ref={graphContainerRef} className="flex min-h-60 flex-1 flex-col">
              {graphMode === "hive" && (
                <SwarmHoneycombGraph
                  workers={state.workers}
                  messages={replayMessages}
                  threads={state.threads}
                  tasks={tasks}
                  overview={overviewNow?.overview ?? null}
                  isReplaying={replayIndex !== null}
                  selectedWorker={inspectedWorkerName}
                  onSelectWorker={handleSelectWorkerAction}
                  questionPending={questionPending}
                  placeOf={placeOf}
                />
              )}

              {graphMode === "mentions" && (
                <SwarmHiveGraph
                  placeOf={placeOf}
                  workers={state.workers}
                  messages={replayMessages}
                  hideInactive={hideInactive}
                  expandAll={expandAllMentions}
                  selectedWorker={inspectedWorkerName}
                  onSelectWorker={handleSelectWorkerAction}
                />
              )}

              {graphMode === "dag" &&
                (effectiveDag ? (
                  <TaskDagDock
                    dag={effectiveDag}
                    onApproveGate={effectiveApproveGate}
                    onRejectGate={effectiveRejectGate}
                    onStartNode={effectiveStartNode}
                    className="min-h-0 flex-1"
                  />
                ) : (
                  <div className="flex min-h-48 flex-1 flex-col items-center justify-center gap-1 p-6 text-center text-support text-muted-foreground">
                    <p className="text-body font-medium text-foreground">No tasks yet</p>
                    <p className="text-support text-muted-foreground">
                      Once the main agent lists tasks, this shows which wait for which.
                    </p>
                  </div>
                ))}
            </div>

            {/* Inline Worker Inspector (opens only when a worker node/bee is clicked) */}
            {inspectedWorker && (
              <section
                data-testid="swarm-worker-inspector"
                className="tx-notice space-y-2 rounded-xl p-3"
              >
                <div className="flex items-center gap-2.5">
                  <SwarmMascotAvatar
                    name={inspectedWorker.name}
                    state={inspectedWorker.state}
                    isCoordinator={normalizeHandle(inspectedWorker.name) === "coordinator"}
                    size={28}
                  />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-body font-semibold text-foreground">
                      @{inspectedWorker.name}
                    </p>
                    <p className="truncate font-mono text-code text-muted-foreground">
                      {getWorkerEffectiveModel(inspectedWorker) || "default model"} ·{" "}
                      {needsPerson(inspectedWorker) ? "Needs you" : workerWord(inspectedWorker)} · {inspectedWorkerMessages.length}{" "}
                      {inspectedWorkerMessages.length === 1 ? "message" : "messages"}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setFromFilter(normalizeHandle(inspectedWorker.name));
                      setActiveTab("board");
                    }}
                    className="rounded-md bg-well px-2 py-1 text-body font-medium text-foreground hover:bg-well/80"
                  >
                    Show its messages
                  </button>
                  <button
                    type="button"
                    aria-label="Close inspector"
                    onClick={() => setInspectedWorkerName(null)}
                    className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-well hover:text-foreground"
                  >
                    <X aria-hidden className="size-3.5" />
                  </button>
                </div>

                {inspectedWorker.ownedSlice && (
                  <p className="text-support text-muted-foreground">{inspectedWorker.ownedSlice}</p>
                )}

                {inspectedWorkerMessages.length > 0 && (
                  <div className="border-t border-hairline/70 pt-2 space-y-1">
                    {inspectedWorkerMessages.slice(-3).map((m) => (
                      <p key={m.seq} className="truncate text-support text-muted-foreground">
                        <span className="font-mono text-foreground">#{m.seq}</span>{" "}
                        {getCachedMessageRenderData(m).summaryInfo.summary}
                      </p>
                    ))}
                  </div>
                )}
              </section>
            )}
          </div>
        </div>
      )}

      {/* ================================================================= */}
      {/* TAB 5: RAW (Monospace JSON inspector — 07_swarm_raw_tab.png)       */}
      {/* ================================================================= */}
      {activeTab === "raw" && (
        <div
          role="tabpanel"
          data-testid="swarm-raw-panel"
          className="flex min-h-0 flex-1 flex-col"
        >
          <div className="mx-auto flex h-full w-full max-w-[760px] flex-col gap-2 px-4 py-3 pb-6">
            <div className="flex items-center justify-between gap-2">
              <div
                role="group"
                aria-label="Raw snapshot file"
                className="inline-flex items-center gap-0.5 rounded-lg bg-well/80 p-0.5 font-mono text-code"
              >
                {(
                  [
                    { id: "full", label: "members.json" },
                    { id: "board", label: "board.jsonl" },
                    { id: "plan", label: "view.json" },
                  ] as const
                ).map((scope) => {
                  const active = rawScope === scope.id;
                  return (
                    <button
                      key={scope.id}
                      type="button"
                      data-testid={`swarm-raw-scope-${scope.id}`}
                      aria-pressed={active}
                      onClick={() => setRawScope(scope.id)}
                      className={cn(
                        "h-6 rounded-md px-2.5 transition-colors",
                        active
                          ? "bg-background font-medium text-foreground shadow-surface"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {scope.label}
                    </button>
                  );
                })}
              </div>

              <button
                type="button"
                data-testid="swarm-raw-copy"
                onClick={() => void handleCopyRaw()}
                className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-body text-muted-foreground transition-colors hover:bg-well hover:text-foreground"
              >
                {rawCopied ? (
                  <CircleCheck aria-hidden className="size-3.5 text-add" />
                ) : (
                  <Copy aria-hidden className="size-3.5" />
                )}
                <span>{rawCopied ? "Copied" : "Copy"}</span>
              </button>
            </div>

            <div className="text-support tabular-nums text-muted-foreground">
              {rawFileName} · {rawSizeLabel}
            </div>

            <pre
              data-testid="swarm-raw-json"
              tabIndex={0}
              className="min-h-0 flex-1 overflow-auto rounded-xl bg-well/60 p-3.5 font-mono text-code leading-relaxed break-words whitespace-pre-wrap text-foreground/85 scrollbar-thin select-text"
            >
              {rawJsonText || "{}"}
            </pre>
          </div>
        </div>
      )}
    </div>
  );
}
