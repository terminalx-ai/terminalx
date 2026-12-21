/**
 * Single-Column 5-Tab Swarm View: Overview, Board, Members, Graph, and Raw
 * (PRO-616 / PRO-624).
 *
 * Calm, single-column Onyx layout:
 * - Compact 2-line sticky header (`Swarm` + `Live` status on line 1;
 *   `Overview | Board N | Members N | Graph | Raw` underline strip on line 2).
 * - Overview (default): GOAL card, Running tasks card, collapsible progress bar,
 *   collapsible Threads list, and "The team" featured worker card + avatar strip.
 * - Board: Full-width borderless chronological feed with sleek search bar,
 *   collapsible filter popover, and on-demand reply/post composer.
 * - Members: Full-width search + coordinator featured row + grouped member rows
 *   with expandable Switch Model / Inspect / Kill actions and inline Add Worker.
 * - Graph: Replay scrubber + segmented `Hive | Mentions | DAG` switcher with
 *   hexagonal Hive map, directed Mentions graph, and integrated Task DAG.
 * - Raw: Monospace JSON/JSONL inspector (`members.json | board.jsonl | view.json`)
 *   with size indicator and Copy action.
 */
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleCheck,
  CircleDashed,
  Copy,
  CornerUpLeft,
  Download,
  ListFilter,
  Maximize2,
  Minimize2,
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
import { StatusPinwheel, type PinwheelState } from "@/components/ui/StatusPinwheel";
import {
  SwarmAllAvatar,
  SwarmHiveGraph,
  SwarmHoneycombGraph,
  SwarmMascotAvatar,
} from "@/components/orchestration/SwarmHiveGraph";
import { TaskDagDock } from "@/components/orchestration/TaskDagDock";
import { copyText } from "@/lib/clipboard";
import { useCloudCatalog } from "@/lib/cloudCatalog";
import { cn } from "@/lib/cn";
import { useMachineConnections } from "@/lib/machineConnections";
import { useModels } from "@/lib/models";
import {
  extractMentions,
  filterSwarmMessages,
  filterSwarmWorkers,
  formatMachineTargetKindBadge,
  formatMachineTargetLabel,
  formatMentionReplyPrefix,
  getMessageMentions,
  getSwarmStatusCounts,
  getWorkerEffectiveModel,
  groupMessagesByThread,
  normalizeHandle,
  tokenizeMessageContent,
  type PublishedSwarmOverview,
  type SwarmBoardState,
  type SwarmHostStats,
  type SwarmMachineTarget,
  type SwarmMessage,
  type SwarmOverviewTask,
  type SwarmOverviewTaskState,
  type SwarmWorker,
  type SwarmWorkerState,
} from "@/lib/swarmBoard";
import type { SwarmPlanTask, SwarmWorkspaceMode } from "@/lib/swarmClient";
import { parseMachineTargetToken } from "@/lib/swarmCommand";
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
  /** Initial active view tab (defaults to `"overview"`; `"hive"` maps to `"graph"`). */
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
  onSendMessage?: (draft: SwarmMessageDraft) => void;
  /** Called when the user marks the board read up to the latest message seq. */
  onMarkRead?: (upToSeq: number) => void;
  /** Called when a user clicks a worker tile/row/node to inspect or focus that worker. */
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
  /** Default worker workspace mode inherited from session / project / global config (defaults to "inherit"). */
  defaultWorkspaceMode?: SwarmWorkspaceMode;
  /** Default worker agent inherited from session / project / global config. */
  defaultWorkerAgent?: string | null;
  /** Default worker model inherited from session / project / global config. */
  defaultWorkerModel?: string | null;
  /** Default worker effort inherited from session / project / global config. */
  defaultWorkerEffort?: string | null;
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
  inherit: "coordinator's checkout",
  share: "same checkout",
  branch: "own branch worktree",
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

function summarizeSwarmMessage(text: string): {
  summary: string;
  isVerbose: boolean;
  hiddenLines: number;
} {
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
    return { id: `${state.swarmId}-dag`, title: `${state.title} — Task DAG`, nodes };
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
    return { id: `${state.swarmId}-overview-dag`, title: `${state.title} — Tasks`, nodes };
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
type ThreadStatus = "waiting" | "blocked" | "needs_you" | "running" | "done";

interface UnifiedThread {
  id: string;
  title: string;
  goal?: string;
  status: ThreadStatus;
  tasks: UnifiedTask[];
}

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
  if (rawState !== "active" && rawState !== "review") return rawState;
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

function deriveThreadStatus(
  tasks: readonly UnifiedTask[],
  fallback?: "active" | "blocked" | "completed",
): ThreadStatus {
  if (tasks.length > 0) {
    if (tasks.every((t) => t.state === "done")) return "done";
    if (tasks.some((t) => t.state === "blocked" || t.state === "failed")) return "blocked";
    // Waiting on the person is an attention state, never a fault.
    if (tasks.some((t) => t.state === "needs_you")) return "needs_you";
    if (tasks.some((t) => t.state === "review")) return "waiting";
    if (tasks.some((t) => t.state === "active")) return "running";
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
      className="inline-block size-3.5 shrink-0 rounded-full border border-dashed border-muted-foreground/60"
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
        onClick={onClick}
        className="inline-flex h-5 shrink-0 items-center gap-1 rounded-full bg-well/85 pl-1 pr-2 text-2xs font-medium text-foreground/85 transition-colors hover:bg-well hover:text-foreground"
      >
        {content}
      </button>
    );
  }
  return (
    <span className="inline-flex h-5 shrink-0 items-center gap-1 rounded-full bg-well/85 pl-1 pr-2 text-2xs font-medium text-foreground/85">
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
        className="inline-flex size-4 shrink-0 items-center justify-center rounded-full bg-add/20 text-add"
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
  state,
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
  defaultWorkspaceMode = "inherit",
  defaultWorkerAgent = null,
  defaultWorkerModel = null,
  defaultWorkerEffort = null,
  defaultMachineTarget = null,
  runHistory,
  selectedRunId,
  onSelectRun,
  readOnly = false,
  className,
}: SwarmBoardViewProps) {
  // Re-read the clock each minute so "updated N min ago" stays true while the board sits open.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const effectiveOverview = overview !== undefined ? overview : (state.overview ?? null);
  const effectiveHostStats = hostStats !== undefined ? hostStats : (state.hostStats ?? null);

  const [activeTab, setActiveTab] = useState<NormalizedSwarmTab>(() =>
    normalizeInitialTab(initialTab),
  );
  const [graphMode, setGraphMode] = useState<SwarmGraphMode>("hive");
  const [internalExpanded, setInternalExpanded] = useState(false);
  const isExpanded = controlledExpanded !== undefined ? controlledExpanded : internalExpanded;

  // Overview state
  const [selectedTeamHandle, setSelectedTeamHandle] = useState<string | null>(null);
  const [progressExpanded, setProgressExpanded] = useState(false);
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
  const [composerOpen, setComposerOpen] = useState(false);
  const [draftText, setDraftText] = useState("");
  const [replyTo, setReplyTo] = useState<SwarmMessage | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const feedScrollRef = useRef<HTMLDivElement>(null);

  // Members tab state
  const modelCatalog = useModels();
  const machineConnections = useMachineConnections();
  const cloudCatalog = useCloudCatalog();
  const defaultTargetToken = formatMachineTargetToken(defaultMachineTarget) || "local";
  const [memberQuery, setMemberQuery] = useState("");
  const [expandedMemberHandle, setExpandedMemberHandle] = useState<string | null>(null);
  const [retiredOpen, setRetiredOpen] = useState(false);
  const [addFormOpen, setAddFormOpen] = useState(false);
  const [newWorkerName, setNewWorkerName] = useState("");
  const [newWorkerBrief, setNewWorkerBrief] = useState("");
  const [newWorkerModelSelection, setNewWorkerModelSelection] = useState<ModelSelectionValue>(() => ({
    agent: defaultWorkerAgent ?? null,
    model: defaultWorkerModel ?? null,
    effort: defaultWorkerEffort ?? null,
  }));
  const [newWorkerWorkspace, setNewWorkerWorkspace] = useState<SwarmWorkspaceMode>(defaultWorkspaceMode);
  const [newWorkerTargetToken, setNewWorkerTargetToken] = useState<string>(defaultTargetToken);

  useEffect(() => {
    if (addFormOpen) return;
    setNewWorkerModelSelection({
      agent: defaultWorkerAgent ?? null,
      model: defaultWorkerModel ?? null,
      effort: defaultWorkerEffort ?? null,
    });
    setNewWorkerWorkspace(defaultWorkspaceMode);
    setNewWorkerTargetToken(defaultTargetToken);
  }, [
    addFormOpen,
    defaultWorkerAgent,
    defaultWorkerModel,
    defaultWorkerEffort,
    defaultWorkspaceMode,
    defaultTargetToken,
  ]);
  const [addBusy, setAddBusy] = useState(false);
  const [switchingWorker, setSwitchingWorker] = useState<string | null>(null);
  const [switchModelSelection, setSwitchModelSelection] = useState<ModelSelectionValue>({
    agent: null,
    model: null,
    effort: null,
  });
  const [switchBusy, setSwitchBusy] = useState(false);
  const [killingWorker, setKillingWorker] = useState<string | null>(null);

  const workerTargetOptions = useMemo(
    () =>
      buildSwarmTargetOptions({
        machines: machineConnections.machines,
        machineStates: machineConnections.states,
        cloudOrgs: cloudCatalog.orgs,
        currentToken: newWorkerTargetToken,
      }),
    [machineConnections.machines, machineConnections.states, cloudCatalog.orgs, newWorkerTargetToken],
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
    setComposerOpen(false);
    setReplyTo(null);
    setAddFormOpen(false);
    setSwitchingWorker(null);
    setExpandedMemberHandle(null);
    setInspectedWorkerName(null);
    setSelectedTeamHandle(null);
    setReplayIndex(null);
    setReplayPlaying(false);
  }, [state.swarmId]);

  const counts = useMemo(() => getSwarmStatusCounts(state), [state]);
  const threadGroups = useMemo(() => groupMessagesByThread(state), [state]);

  const workerByHandle = useMemo(() => {
    const map = new Map<string, SwarmWorker>();
    for (const w of state.workers) {
      map.set(normalizeHandle(w.name), w);
    }
    return map;
  }, [state.workers]);

  const latestMessageByWorker = useMemo(() => {
    const map = new Map<string, SwarmMessage>();
    for (const msg of state.messages) {
      const h = normalizeHandle(msg.sender);
      const prev = map.get(h);
      if (!prev || msg.seq >= prev.seq) map.set(h, msg);
    }
    return map;
  }, [state.messages]);

  const postsByWorker = useMemo(() => {
    const map = new Map<string, number>();
    for (const msg of state.messages) {
      const h = normalizeHandle(msg.sender);
      map.set(h, (map.get(h) ?? 0) + 1);
    }
    return map;
  }, [state.messages]);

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

  // Auto-follow newest message on Board when Follow is enabled
  useEffect(() => {
    if (activeTab !== "board" || !autoFollow) return;
    const el = feedScrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [activeTab, autoFollow, state.messages.length]);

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

  // Track owners that posted a [done] report after the overview was last published (S1/S2 live sync).
  const ownersDoneAfterOverview = useMemo(() => {
    const done = new Set<string>();
    const cutoffMs = effectiveOverview?.updatedAt ? Date.parse(effectiveOverview.updatedAt) : Number.NaN;
    if (!Number.isFinite(cutoffMs)) return done;
    for (const msg of state.messages) {
      const msgMs = Date.parse(msg.createdAt);
      if (!Number.isFinite(msgMs) || msgMs <= cutoffMs) continue;
      if (/\[done\]/i.test(msg.text)) {
        done.add(normalizeHandle(msg.sender));
      }
    }
    return done;
  }, [effectiveOverview?.updatedAt, state.messages]);

  // Unified tasks & threads for Overview (prefers published overview, falls back to plan tasks & threads)
  const { unifiedTasks, unifiedThreads } = useMemo(() => {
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

      const orphanTasks = taskList.filter((t) => !assignedIds.has(t.id));
      if (orphanTasks.length > 0) {
        threadsList.push({
          id: "unassigned-tasks",
          title: threadsList.length === 0 ? "Tasks" : "Other tasks",
          status: deriveThreadStatus(orphanTasks),
          tasks: orphanTasks,
        });
      }

      return { unifiedTasks: taskList, unifiedThreads: threadsList };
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

    return { unifiedTasks: planList, unifiedThreads: threadsList };
  }, [effectiveOverview, tasks, state.threads, workerByHandle, ownersDoneAfterOverview]);

  // Open tasks (active, review, blocked, needs-you, or non-done tasks owned by a working
  // worker), split into Running, Needs you and Blocked groups. Never include tasks whose
  // owners are all killed, stopped, failed, or done.
  const { runningTasks, needsYouTasks, blockedTasks } = useMemo(() => {
    let open = unifiedTasks.filter((t) => {
      if (hasOnlyTerminalOwners(t.owners, workerByHandle)) return false;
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
      runningTasks: open.filter((t) => t.state !== "blocked" && t.state !== "needs_you"),
      needsYouTasks: open.filter((t) => t.state === "needs_you"),
      blockedTasks: open.filter((t) => t.state === "blocked"),
    };
  }, [unifiedTasks, workerByHandle, selectedTeamHandle]);

  const doneTasksCount = useMemo(
    () => unifiedTasks.filter((t) => t.state === "done").length,
    [unifiedTasks],
  );
  const openThreadsCount = useMemo(
    () => unifiedThreads.filter((th) => th.status !== "done").length,
    [unifiedThreads],
  );

  // Board filtered messages
  const baseFilteredMessages = useMemo(() => {
    const list = filterSwarmMessages(state, {
      query,
      mention: mentionFilter ?? undefined,
      threadId: selectedThreadId ?? undefined,
      onlyUnread,
    });
    if (!fromFilter) return list;
    const normFrom = normalizeHandle(fromFilter);
    return list.filter((m) => normalizeHandle(m.sender) === normFrom);
  }, [state, query, fromFilter, mentionFilter, selectedThreadId, onlyUnread]);

  const visibleMessages = useMemo(() => {
    if (categoryFilter === "all") return baseFilteredMessages;
    if (categoryFilter === "done") return baseFilteredMessages.filter((m) => Boolean(m.isDone));
    if (categoryFilter === "decisions") return baseFilteredMessages.filter((m) => isDecisionMessage(m));
    return baseFilteredMessages.filter((m) => getMessageMentions(m).length > 0);
  }, [baseFilteredMessages, categoryFilter]);

  const hasActiveBoardFilters = Boolean(
    fromFilter || mentionFilter || selectedThreadId || onlyUnread || categoryFilter !== "all",
  );

  const clearBoardFilters = () => {
    setQuery("");
    setFromFilter("");
    setMentionFilter(null);
    setSelectedThreadId(null);
    setCategoryFilter("all");
    setOnlyUnread(false);
  };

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
  const workingMembers = useMemo(
    () => nonCoordinatorMembers.filter((w) => w.state === "working"),
    [nonCoordinatorMembers],
  );
  const blockedMembers = useMemo(
    () => nonCoordinatorMembers.filter((w) => w.state === "blocked"),
    [nonCoordinatorMembers],
  );
  const standingByMembers = useMemo(
    () => nonCoordinatorMembers.filter((w) => w.state === "waiting" || w.state === "done"),
    [nonCoordinatorMembers],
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
  const replayMessages = useMemo(
    () => state.messages.slice(0, effectiveReplayCount),
    [state.messages, effectiveReplayCount],
  );
  const replayDuration = useMemo(() => formatDurationSpan(replayMessages), [replayMessages]);

  const effectiveDag = useMemo(
    () => dag ?? buildSynthesizedTaskDag(state, tasks, effectiveOverview),
    [dag, state, tasks, effectiveOverview],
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
  const openComposerWithReply = (targetReply?: SwarmMessage) => {
    setComposerOpen(true);
    setActiveTab("board");
    if (targetReply) {
      const normalized = normalizeHandle(targetReply.sender);
      setReplyTo(targetReply);
      const prefix = formatMentionReplyPrefix(normalized, targetReply.seq);
      setDraftText((prev) => (prev.trim().startsWith(`@${normalized}`) ? prev : `${prefix}${prev}`));
    }
    window.setTimeout(() => inputRef.current?.focus(), 0);
  };

  const insertMention = (handle: string) => {
    const normalized = normalizeHandle(handle);
    if (!normalized) return;
    setComposerOpen(true);
    setDraftText((prev) => {
      const token = `@${normalized}`;
      if (!prev.trim()) return `${token} `;
      return prev.endsWith(" ") ? `${prev}${token} ` : `${prev} ${token} `;
    });
    window.setTimeout(() => inputRef.current?.focus(), 0);
  };

  const handleSubmitMessage = (event?: FormEvent) => {
    event?.preventDefault();
    const trimmed = draftText.trim();
    if (!trimmed) return;
    const mentions = extractMentions(trimmed);
    effectiveSendMessage?.({
      text: trimmed,
      threadId: selectedThreadId ?? replyTo?.threadId,
      replyToSeq: replyTo?.seq,
      mentions,
    });
    setDraftText("");
    setReplyTo(null);
  };

  const handleComposerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      handleSubmitMessage();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      if (replyTo) {
        setReplyTo(null);
      } else {
        setComposerOpen(false);
      }
    }
  };

  const handleAddWorkerSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const name = newWorkerName.trim();
    const brief = newWorkerBrief.trim();
    if (!name || !brief || !effectiveAddWorker) return;
    setAddBusy(true);
    try {
      const parsedTarget =
        newWorkerTargetToken && newWorkerTargetToken !== "local"
          ? parseMachineTargetToken(newWorkerTargetToken)
          : undefined;
      await effectiveAddWorker({
        name,
        brief,
        ...(newWorkerModelSelection.agent ? { agent: newWorkerModelSelection.agent } : {}),
        model: newWorkerModelSelection.model?.trim() || undefined,
        ...(newWorkerModelSelection.effort ? { effort: newWorkerModelSelection.effort } : {}),
        workspaceMode: newWorkerWorkspace,
        ...(parsedTarget ? { machineTarget: parsedTarget } : {}),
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
    } finally {
      setAddBusy(false);
    }
  };

  const handleSwitchModelSubmit = async (workerName: string) => {
    const nextModel = switchModelSelection.model?.trim();
    if (!nextModel || !effectiveSwitchWorkerModel) return;
    setSwitchBusy(true);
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
    } finally {
      setSwitchBusy(false);
    }
  };

  const handleKillWorker = async (workerName: string) => {
    if (!effectiveKillWorker) return;
    setKillingWorker(workerName);
    try {
      await effectiveKillWorker(workerName);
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
    group: "running" | "needs-you" | "blocked",
  ) => {
    const primaryOwner = task.owners[0];
    const ownerWorker = primaryOwner
      ? workerByHandle.get(normalizeHandle(primaryOwner))
      : undefined;
    return (
      <li
        key={`${group}-${task.id}`}
        className="flex items-start gap-2.5 py-2 first:pt-2 last:pb-0"
      >
        <div className="mt-0.5">
          <TaskStatusDot state={task.state} questionPending={questionPending} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="min-w-0 flex-1 truncate text-xs font-semibold text-foreground">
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
            <p className="mt-0.5 truncate text-2xs text-muted-foreground">{task.note}</p>
          )}
        </div>
      </li>
    );
  };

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
    const targetKindBadge = formatMachineTargetKindBadge(worker.machineTarget.kind);
    const targetHostLabel = formatMachineTargetLabel(worker.machineTarget);
    const targetBadgeText =
      worker.machineTarget.kind === "auto"
        ? "Auto"
        : worker.machineTarget.kind === "local" &&
            (!worker.machineTarget.label || worker.machineTarget.label.toLowerCase() === "local") &&
            (!worker.machineTarget.hostId || worker.machineTarget.hostId.toLowerCase() === "local")
          ? "Local"
          : `${targetKindBadge} · ${targetHostLabel}`;
    const telemetry = getWorkerTelemetry(worker);
    const wsMode = getWorkerWorkspaceMode(worker);
    const latestMsg = latestMessageByWorker.get(handle);
    const lastSeq = latestMsg?.seq ?? telemetry.lastPostSeq;
    const isExpandedRow = expandedMemberHandle === handle;
    const isSwitching = switchingWorker === handle;
    const isKilling = killingWorker === handle;

    const metaParts: string[] = [];
    if (lastSeq && lastSeq > 0) metaParts.push(`#${lastSeq}`);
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
      ? summarizeSwarmMessage(latestMsg.text).summary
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
          onClick={() => {
            setExpandedMemberHandle((prev) => (prev === handle ? null : handle));
            onSelectWorker?.(worker);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setExpandedMemberHandle((prev) => (prev === handle ? null : handle));
              onSelectWorker?.(worker);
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
            {worker.state === "working" && (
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
                className="absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full bg-muted-foreground ring-2 ring-background"
              />
            )}
          </div>

          <div className="min-w-0 flex-1">
            <div className="flex items-baseline gap-2 min-w-0">
              <span className="shrink-0 text-xs font-semibold text-foreground">
                @{worker.name}
              </span>
              <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                {isCoord ? worker.role || "Coordinator" : worker.ownedSlice || worker.role || ""}
              </span>
            </div>

            <div className="mt-1 flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
              {(workerAgent || providerModelDisplay) && (
                <span className="inline-flex items-center gap-1 font-mono text-2xs text-foreground/85">
                  {workerAgent && (
                    <AgentMark id={workerAgent} brand decorative className="size-3 shrink-0" />
                  )}
                  <span>{providerModelDisplay}</span>
                </span>
              )}
              {worker.effort && (
                <span
                  data-testid={`swarm-worker-effort-${handle}`}
                  className="inline-flex items-center rounded-md border border-hairline bg-well/70 px-1.5 py-0.5 text-2xs font-medium text-foreground/85"
                >
                  {formatModelEffortLabel(worker.effort)}
                </span>
              )}
              <span
                data-testid={`swarm-worker-target-${handle}`}
                className="inline-flex items-center rounded-md bg-well px-1.5 py-0.5 font-mono text-2xs text-muted-foreground"
              >
                {targetBadgeText}
              </span>
              {metaParts.length > 0 && (
                <span className="font-mono text-2xs tabular-nums text-muted-foreground">
                  {metaParts.join(" · ")}
                </span>
              )}
            </div>

            {snippet && (
              <p
                className={cn(
                  "mt-1 text-xs leading-relaxed",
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

        {/* Subtle on-click action row (Switch model / Filter posts / Kill) */}
        {isExpandedRow && (
          <div
            data-testid={`swarm-member-actions-${handle}`}
            className="mt-2.5 ml-14 flex flex-wrap items-center gap-1.5 border-t border-hairline/70 pt-2"
          >
            {wsMode && (
              <span
                data-testid={`swarm-worker-workspace-${handle}`}
                className="rounded-md bg-well px-1.5 py-0.5 font-mono text-2xs text-muted-foreground"
              >
                {WORKSPACE_MODE_LABEL[wsMode]}
              </span>
            )}
            <span className="rounded-md bg-well px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">
              {targetBadgeText}
            </span>

            <span className="flex-1" />

            <button
              type="button"
              onClick={() => {
                setFromFilter(handle);
                setActiveTab("board");
              }}
              className="inline-flex h-6 items-center rounded-md px-2 text-2xs font-medium text-muted-foreground transition-colors hover:bg-well hover:text-foreground"
            >
              View posts
            </button>

            {onOpenWorkerTab && worker.tabId && (
              <button
                type="button"
                data-testid={`swarm-open-tab-btn-${handle}`}
                onClick={() => onOpenWorkerTab(worker)}
                className="inline-flex h-6 items-center rounded-md px-2 text-2xs font-medium text-muted-foreground transition-colors hover:bg-well hover:text-foreground"
              >
                Open tab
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
                className="inline-flex h-6 items-center rounded-md px-2 text-2xs font-medium text-muted-foreground transition-colors hover:bg-well hover:text-foreground"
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
                className="inline-flex h-6 items-center gap-1 rounded-md px-2 text-2xs font-medium text-destructive/85 transition-colors hover:bg-destructive/10 hover:text-destructive disabled:opacity-50"
              >
                <Trash2 aria-hidden className="size-3" />
                {isKilling ? "Killing…" : "Kill"}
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
                  onClick={() => setSwitchingWorker(null)}
                  className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-well hover:text-foreground"
                >
                  <X aria-hidden className="size-3.5" />
                </button>
              </form>
            )}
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
      {/* 2-Line Ultra-Clean Sticky Header */}
      <header className="min-w-0 shrink-0 border-b border-hairline bg-background">
        {/* Line 1: Title + Live status + subtle expand icon */}
        <div className="mx-auto flex w-full min-w-0 max-w-[760px] items-center justify-between gap-2 px-4 pt-3 pb-1">
          <h2 className="min-w-0 flex-1 truncate text-sm font-semibold tracking-tight text-foreground">
            {effectiveOverview?.overview.goal?.title || state.title || "Swarm"}
          </h2>

          <div className="flex shrink-0 items-center gap-2">
            <span
              data-testid="swarm-live-indicator"
              className="inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground"
            >
              <StatusPinwheel state={isLive && !isReadOnly ? "working" : "stopped"} decorative className="size-3" />
              {isReadOnly ? "Read-only" : isLive ? "Live" : "Synced"}
            </span>

            {!hideExpandToggle && (
              <button
                type="button"
                data-testid="swarm-expand-toggle"
                onClick={handleToggleExpand}
                aria-label={isExpanded ? "Restore swarm panel" : "Expand swarm panel"}
                title={isExpanded ? "Restore" : "Expand"}
                className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground/75 transition-colors hover:bg-well/70 hover:text-foreground"
              >
                {isExpanded ? (
                  <Minimize2 aria-hidden className="size-3.5" />
                ) : (
                  <Maximize2 aria-hidden className="size-3.5" />
                )}
              </button>
            )}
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
              aria-label="Swarm run history"
              className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto scrollbar-none"
            >
              {orderedRuns.map((run) => {
                const isSelected = run.swarmId === currentRunId;
                const statusLabel = run.isSuperseded
                  ? "Superseded"
                  : run.isLive
                    ? "Live"
                    : "Latest";
                const label = `Task ${run.runNumber} (${statusLabel})`;
                return (
                  <button
                    key={run.swarmId}
                    type="button"
                    data-testid={`swarm-run-option-${run.swarmId}`}
                    aria-pressed={isSelected}
                    title={run.title ? `${run.title} — ${statusLabel}` : label}
                    onClick={() => onSelectRun?.(run.swarmId)}
                    className={cn(
                      "inline-flex h-5 max-w-44 min-w-0 shrink-0 items-center gap-1 rounded-full px-2 text-2xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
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
                className="inline-flex h-5 shrink-0 items-center gap-1 rounded-full bg-accent/15 px-2 text-2xs font-medium text-accent transition-colors hover:bg-accent/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
              >
                <span className="truncate">Jump to latest</span>
              </button>
            )}
          </div>
        )}

        {/* Line 2: 5-Tab Underline Navigation */}
        <nav
          role="tablist"
          aria-label="Swarm views"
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
          className="mx-auto flex w-full min-w-0 max-w-[760px] items-center gap-3.5 overflow-x-auto px-4 scrollbar-none sm:gap-5"
        >
          {(
            [
              { id: "overview", label: "Overview", count: null },
              { id: "board", label: "Board", count: state.messages.length },
              { id: "members", label: "Members", count: state.workers.length },
              { id: "graph", label: "Graph", count: null },
              { id: "raw", label: "Raw", count: null },
            ] as const
          ).map((tab) => {
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                tabIndex={active ? 0 : -1}
                data-testid={`swarm-tab-${tab.id}`}
                onClick={() => setActiveTab(tab.id)}
                className={cn(
                  "relative inline-flex h-8 shrink-0 items-center gap-1.5 rounded-t-md border-b-2 px-1 text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50",
                  active
                    ? "border-foreground text-foreground"
                    : "border-transparent text-muted-foreground hover:text-foreground",
                )}
              >
                <span>{tab.label}</span>
                {tab.count !== null && (
                  <span className="font-normal tabular-nums text-muted-foreground">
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
          <div className="mx-auto flex max-w-[760px] flex-col gap-3 px-4 py-3.5 pb-8">
            {/* GOAL Card */}
            <section
              data-testid="swarm-overview-goal"
              className="rounded-xl border border-hairline bg-card/55 px-3.5 py-3"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
                  GOAL
                </span>
                {effectiveOverview && (
                  <div className="flex shrink-0 items-center gap-2 text-2xs text-muted-foreground">
                    {updatedText && (
                      <span
                        data-testid="swarm-overview-updated"
                        title={effectiveOverview.updatedAt}
                        className="tabular-nums text-muted-foreground"
                      >
                        {updatedText}
                      </span>
                    )}
                    <span
                      data-testid="swarm-overview-revision"
                      className="font-mono tabular-nums text-muted-foreground"
                    >
                      rev #{effectiveOverview.revision}
                    </span>
                  </div>
                )}
              </div>
              <p className="mt-1 text-sm font-semibold leading-snug text-foreground">
                {effectiveOverview?.overview.goal?.title || state.title || "Swarm"}
              </p>
              {effectiveOverview?.overview.goal?.line && (
                <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                  {effectiveOverview.overview.goal.line}
                </p>
              )}
            </section>

            {/* Running N Card */}
            {(runningTasks.length > 0 || counts.working > 0) && (
              <section
                data-testid="swarm-overview-running"
                className="rounded-xl border border-hairline bg-card/55 px-3.5 py-3"
              >
                <div className="flex items-center gap-2">
                  <span
                    aria-hidden
                    className="size-2 shrink-0 rounded-full bg-accent ring-2 ring-accent/25"
                  />
                  <span className="text-xs font-semibold text-foreground">Running</span>
                  <span
                    data-testid="swarm-overview-running-count"
                    className="text-xs tabular-nums text-muted-foreground"
                  >
                    {runningTasks.length > 0 ? runningTasks.length : counts.working}
                  </span>
                </div>

                {runningTasks.length > 0 ? (
                  <ul className="mt-2.5 flex flex-col divide-y divide-hairline/70">
                    {runningTasks.map((task) => renderOverviewTaskRow(task, "running"))}
                  </ul>
                ) : (
                  <ul className="mt-2.5 flex flex-col divide-y divide-hairline/70">
                    {state.workers
                      .filter((w) => w.state === "working")
                      .map((w) => {
                        const latest = latestMessageByWorker.get(normalizeHandle(w.name));
                        return (
                          <li
                            key={`active-worker-${w.id}`}
                            className="flex items-start gap-2.5 py-2 first:pt-2 last:pb-0"
                          >
                            <div className="mt-0.5">
                              <TaskStatusDot state="active" />
                            </div>
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-2">
                                <span className="min-w-0 flex-1 truncate text-xs font-semibold text-foreground">
                                  {w.ownedSlice || w.role || `@${w.name}`}
                                </span>
                                <MiniWorkerChip
                                  handle={w.name}
                                  state={w.state}
                                  onClick={() => handleSelectWorkerAction(w)}
                                />
                              </div>
                              {latest && (
                                <p className="mt-0.5 truncate text-2xs text-muted-foreground">
                                  {summarizeSwarmMessage(latest.text).summary}
                                </p>
                              )}
                            </div>
                          </li>
                        );
                      })}
                  </ul>
                )}
              </section>
            )}

            {/* Needs you N Card: waiting on the person, an attention state, not a fault. Shown only while a
                question or approval is really pending; otherwise the same tasks wait for the person's go. */}
            {needsYouTasks.length > 0 && questionPending && (
              <section
                data-testid="swarm-overview-needs-you"
                className="rounded-xl border border-hairline bg-card/55 px-3.5 py-3"
              >
                <div className="flex items-center gap-2">
                  <span
                    aria-hidden
                    className="size-2 shrink-0 rounded-full bg-warning ring-2 ring-warning/25"
                  />
                  <span className="text-xs font-semibold text-foreground">Needs you</span>
                  <span
                    data-testid="swarm-overview-needs-you-count"
                    className="text-xs tabular-nums text-muted-foreground"
                  >
                    {needsYouTasks.length}
                  </span>
                </div>
                <ul className="mt-2.5 flex flex-col divide-y divide-hairline/70">
                  {needsYouTasks.map((task) => renderOverviewTaskRow(task, "needs-you"))}
                </ul>
              </section>
            )}

            {needsYouTasks.length > 0 && !questionPending && (
              <section
                data-testid="swarm-overview-waiting-go"
                className="rounded-xl border border-hairline bg-card/55 px-3.5 py-3"
              >
                <div className="flex items-center gap-2">
                  <span
                    aria-hidden
                    className="size-2 shrink-0 rounded-full border border-dashed border-muted-foreground/60"
                  />
                  <span className="text-xs font-semibold text-foreground">Waiting for your go</span>
                  <span
                    data-testid="swarm-overview-waiting-go-count"
                    className="text-xs tabular-nums text-muted-foreground"
                  >
                    {needsYouTasks.length}
                  </span>
                </div>
                <ul className="mt-2.5 flex flex-col divide-y divide-hairline/70">
                  {needsYouTasks.map((task) => renderOverviewTaskRow(task, "needs-you"))}
                </ul>
              </section>
            )}

            {/* Blocked N Card */}
            {blockedTasks.length > 0 && (
              <section
                data-testid="swarm-overview-blocked"
                className="rounded-xl border border-hairline bg-card/55 px-3.5 py-3"
              >
                <div className="flex items-center gap-2">
                  <span
                    aria-hidden
                    className="size-2 shrink-0 rounded-full bg-destructive ring-2 ring-destructive/25"
                  />
                  <span className="text-xs font-semibold text-foreground">Blocked</span>
                  <span
                    data-testid="swarm-overview-blocked-count"
                    className="text-xs tabular-nums text-muted-foreground"
                  >
                    {blockedTasks.length}
                  </span>
                </div>
                <ul className="mt-2.5 flex flex-col divide-y divide-hairline/70">
                  {blockedTasks.map((task) => renderOverviewTaskRow(task, "blocked"))}
                </ul>
              </section>
            )}

            {/* Collapsible Progress Summary Row */}
            <section
              data-testid="swarm-overview-progress"
              className="overflow-hidden rounded-xl border border-hairline bg-card/55"
            >
              <button
                type="button"
                aria-expanded={progressExpanded}
                onClick={() => setProgressExpanded((v) => !v)}
                className="flex w-full items-center gap-2.5 px-3.5 py-2.5 text-left transition-colors hover:bg-well/40"
              >
                <ProgressDonut done={doneTasksCount} total={unifiedTasks.length} />
                <span className="text-xs tabular-nums text-muted-foreground">
                  {unifiedTasks.length > 0 ? (
                    <>
                      <strong className="font-semibold text-foreground">
                        {doneTasksCount} of {unifiedTasks.length}
                      </strong>{" "}
                      tasks done
                    </>
                  ) : (
                    <>
                      <strong className="font-semibold text-foreground">
                        {state.workers.length}
                      </strong>{" "}
                      {state.workers.length === 1 ? "member" : "members"} · {state.messages.length}{" "}
                      {state.messages.length === 1 ? "post" : "posts"}
                    </>
                  )}
                </span>

                <span className="ml-auto inline-flex items-center gap-1.5 text-2xs tabular-nums text-muted-foreground">
                  <span>
                    {openThreadsCount} {openThreadsCount === 1 ? "thread" : "threads"} open
                  </span>
                  <ChevronDown
                    aria-hidden
                    className={cn(
                      "size-3.5 transition-transform",
                      progressExpanded && "rotate-180",
                    )}
                  />
                </span>
              </button>

              {progressExpanded && (
                <div className="border-t border-hairline px-3.5 py-2.5 space-y-2">
                  {unifiedTasks.length === 0 ? (
                    <p
                      data-testid="swarm-overview-empty"
                      className="text-2xs text-muted-foreground"
                    >
                      No structured tasks published yet. Activity updates automatically as the
                      coordinator reports progress.
                    </p>
                  ) : (
                    <ul className="flex flex-col divide-y divide-hairline/60">
                      {unifiedTasks.map((t) => (
                        <li key={`prog-${t.id}`} className="flex items-center gap-2 py-1.5 text-xs">
                          <TaskStatusDot state={t.state} questionPending={questionPending} />
                          <span className="min-w-0 flex-1 truncate text-foreground/90">
                            {t.title}
                          </span>
                          {t.progress && t.progress.total > 0 && (
                            <span className="font-mono text-2xs tabular-nums text-muted-foreground">
                              {t.progress.done}/{t.progress.total}
                            </span>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}

                  {effectiveHostStats && (
                    <div
                      data-testid="swarm-host-stats"
                      className="flex flex-wrap items-center gap-2 border-t border-hairline/60 pt-2 font-mono text-2xs tabular-nums text-muted-foreground"
                    >
                      <span>{effectiveHostStats.toolEvents} tools</span>
                      {effectiveHostStats.toolFailures > 0 && (
                        <span
                          data-testid="swarm-host-tool-failures"
                          className="text-warning"
                        >
                          {effectiveHostStats.toolFailures} failed
                        </span>
                      )}
                      {hostErrorCount > 0 && (
                        <span
                          data-testid="swarm-host-errors"
                          className="text-destructive"
                        >
                          {hostErrorCount} err
                        </span>
                      )}
                    </div>
                  )}
                </div>
              )}
            </section>

            {/* Threads Section */}
            {unifiedThreads.length > 0 && (
              <section className="space-y-2 pt-1">
                <h3 className="text-xs font-semibold text-foreground">Threads</h3>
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
                        ? "Blocked"
                        : shown === "needs_you"
                          ? "Needs you"
                          : shown === "waiting_go"
                            ? "waiting for your go"
                            : shown === "running"
                              ? "Active"
                              : "Waiting";

                  const cardTone =
                    shown === "blocked"
                      ? "border-destructive/35 bg-card/55"
                      : shown === "needs_you"
                        ? "border-warning/35 bg-card/55"
                        : shown === "done"
                          ? "border-hairline bg-transparent"
                          : "border-hairline bg-card/55";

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
                            : null;

                  const statusTextTone =
                    shown === "needs_you"
                      ? "text-warning"
                      : shown === "blocked"
                        ? "text-destructive"
                        : "text-muted-foreground";

                  return (
                    <div
                      key={th.id}
                      data-testid={`swarm-overview-thread-${th.id}`}
                      className={cn("rounded-xl border px-3.5 py-2.5", cardTone)}
                    >
                      <button
                        type="button"
                        aria-expanded={open}
                        onClick={() =>
                          setThreadOpenMap((prev) => ({ ...prev, [th.id]: !open }))
                        }
                        className="flex w-full items-center gap-2 text-left"
                      >
                        {threadGlyph ? (
                          <StatusPinwheel state={threadGlyph} decorative className="size-3" />
                        ) : (
                          <span
                            aria-hidden
                            className="inline-block size-3 shrink-0 rounded-full border border-dashed border-muted-foreground/60"
                          />
                        )}
                        <span className="min-w-0 truncate text-xs font-semibold text-foreground">
                          {th.title}
                        </span>
                        <span className={cn("shrink-0 text-2xs", statusTextTone)}>
                          {statusLabel}
                        </span>

                        <span className="ml-auto inline-flex shrink-0 items-center gap-2">
                          {thTotal > 0 && (
                            <>
                              <span
                                aria-hidden
                                className="inline-flex h-1 w-7 overflow-hidden rounded-full bg-well"
                              >
                                <span
                                  className="h-full bg-add"
                                  style={{ width: `${Math.round((thDone / thTotal) * 100)}%` }}
                                />
                                {thDone < thTotal && (
                                  <span
                                    className={cn(
                                      "h-full flex-1",
                                      shown === "blocked"
                                        ? "bg-destructive/75"
                                        : shown === "needs_you"
                                          ? "bg-warning/75"
                                          : shown === "running"
                                            ? "bg-accent/75"
                                            : "bg-muted-foreground/40",
                                    )}
                                  />
                                )}
                              </span>
                              <span className="font-mono text-2xs tabular-nums text-muted-foreground">
                                {thDone}/{thTotal}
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
                        <ul className="mt-2.5 ml-4 flex flex-col gap-2 border-t border-hairline/75 pt-2.5">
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
                                className="flex items-center gap-2 text-xs"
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
                                    <span className="block truncate text-2xs text-muted-foreground">
                                      {task.note}
                                    </span>
                                  )}
                                </div>
                                {task.progress && task.progress.total > 0 && (
                                  <span className="font-mono text-2xs tabular-nums text-muted-foreground">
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
                        <p className="mt-2 ml-4 border-t border-hairline/75 pt-2 text-2xs text-muted-foreground">
                          {th.goal}
                        </p>
                      )}
                    </div>
                  );
                })}
              </section>
            )}

            {/* The team Section */}
            {state.workers.length > 0 && (
              <section data-testid="swarm-overview-team" className="space-y-2.5 pt-2">
                <h3 className="text-xs font-semibold text-foreground">The team</h3>

                {featuredWorker && (
                  <button
                    type="button"
                    data-testid="swarm-team-featured"
                    onClick={() => {
                      onSelectWorker?.(featuredWorker);
                      setExpandedMemberHandle(normalizeHandle(featuredWorker.name));
                      setActiveTab("members");
                    }}
                    className="flex w-full items-center gap-3 rounded-xl border border-hairline bg-card/55 p-3 text-left transition-colors hover:border-hairline-strong"
                  >
                    <SwarmMascotAvatar
                      name={featuredWorker.name}
                      state={featuredWorker.state}
                      isCoordinator={normalizeHandle(featuredWorker.name) === "coordinator"}
                      size={56}
                      className="rounded-xl"
                    />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-semibold text-foreground">
                        {normalizeHandle(featuredWorker.name) === "coordinator"
                          ? "Coordinator"
                          : `@${featuredWorker.name}`}
                      </p>
                      <p className="mt-0.5 truncate text-xs text-muted-foreground">
                        {(() => {
                          const latest = latestMessageByWorker.get(
                            normalizeHandle(featuredWorker.name),
                          );
                          if (latest) return summarizeSwarmMessage(latest.text).summary;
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
                        "max-w-full truncate text-2xs",
                        selectedTeamHandle === null
                          ? "font-medium text-foreground"
                          : "text-muted-foreground",
                      )}
                    >
                      All
                    </span>
                  </button>

                  {overviewNonCoordWorkers.map((worker) => {
                    const handle = normalizeHandle(worker.name);
                    const selected = selectedTeamHandle === handle;
                    return (
                      <button
                        key={worker.id}
                        type="button"
                        data-testid={`swarm-worker-card-${handle}`}
                        onClick={() => {
                          setSelectedTeamHandle((prev) => (prev === handle ? null : handle));
                          onSelectWorker?.(worker);
                        }}
                        className="group relative flex w-12 flex-col items-center gap-1"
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
                          {worker.state === "working" && (
                            <StatusPinwheel
                              state="working"
                              decorative
                              data-testid={`swarm-worker-pulse-${handle}`}
                              className="absolute -top-0.5 -right-0.5 size-3 rounded-full bg-background"
                            />
                          )}
                          {worker.state === "blocked" && (
                            <span
                              aria-hidden
                              className="absolute -top-0.5 -right-0.5 size-2.5 rounded-full bg-muted-foreground ring-2 ring-background"
                            />
                          )}
                        </div>
                        <span
                          className={cn(
                            "max-w-full truncate text-2xs",
                            selected
                              ? "font-medium text-foreground"
                              : "text-muted-foreground",
                          )}
                        >
                          @{handle}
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
                <label className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg border border-transparent bg-well/70 px-2.5 text-muted-foreground transition-colors focus-within:border-accent/55 focus-within:bg-background">
                  <Search aria-hidden className="size-3.5 shrink-0" />
                  <input
                    type="search"
                    data-testid="swarm-search-input"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="Search"
                    aria-label="Search board messages"
                    className="min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground"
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
                  aria-label="Toggle board filters"
                  title="Filters"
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
                    aria-label="Post message"
                    title="Post message to board"
                    onClick={() => {
                      setComposerOpen((v) => !v);
                      if (!composerOpen) {
                        window.setTimeout(() => inputRef.current?.focus(), 0);
                      }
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
                        "h-7 rounded-md bg-transparent px-2 text-xs outline-none transition-colors hover:bg-well/70",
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
                        "h-7 rounded-md bg-transparent px-2 text-xs outline-none transition-colors hover:bg-well/70",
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
                        "h-7 rounded-md bg-transparent px-2 text-xs outline-none transition-colors hover:bg-well/70",
                        onlyUnread || categoryFilter !== "all"
                          ? "bg-well text-foreground"
                          : "text-muted-foreground",
                      )}
                    >
                      <option value="all">All types</option>
                      <option value="mentions">Mentions</option>
                      <option value="done">Done</option>
                      <option value="decisions">Decisions</option>
                      <option value="unread">Unread ({counts.unreadMessages})</option>
                    </select>

                    {threadGroups.length > 1 && (
                      <select
                        data-testid="swarm-filter-thread"
                        aria-label="Filter by thread"
                        value={selectedThreadId ?? ""}
                        onChange={(e) => setSelectedThreadId(e.target.value || null)}
                        className={cn(
                          "h-7 max-w-44 truncate rounded-md bg-transparent px-2 text-xs outline-none transition-colors hover:bg-well/70",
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

                    <label className="ml-auto inline-flex cursor-pointer items-center gap-1.5 text-2xs text-muted-foreground select-none">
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
                      <span>Follow</span>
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
                            "inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-2xs transition-colors",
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

                    {effectiveMarkRead && counts.unreadMessages > 0 && (
                      <button
                        type="button"
                        data-testid="swarm-mark-read"
                        onClick={() => effectiveMarkRead(headSeq)}
                        className="ml-auto inline-flex h-6 shrink-0 items-center rounded-full px-2.5 text-2xs text-accent transition-colors hover:bg-accent/10"
                      >
                        Mark read
                      </button>
                    )}

                    {hasActiveBoardFilters && (
                      <button
                        type="button"
                        data-testid="swarm-clear-filters"
                        onClick={clearBoardFilters}
                        className="inline-flex h-6 shrink-0 items-center rounded-full px-2 text-2xs text-muted-foreground hover:text-foreground"
                      >
                        Reset
                      </button>
                    )}
                  </div>
                </div>
              )}

              {/* Active mention chip indicator when clicked inline while filter panel is closed */}
              {!filtersOpen && (mentionFilter || fromFilter || selectedThreadId) && (
                <div
                  data-testid="active-mention-filter"
                  className="flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground"
                >
                  <span>Filtered:</span>
                  {fromFilter && (
                    <span className="rounded-full bg-well px-2 py-0.5 font-mono text-foreground">
                      from @{fromFilter}
                    </span>
                  )}
                  {mentionFilter && (
                    <span className="rounded-full bg-well px-2 py-0.5 font-mono text-foreground">
                      @{mentionFilter}
                    </span>
                  )}
                  {selectedThreadId && (
                    <span className="rounded-full bg-well px-2 py-0.5 text-foreground">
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
                <form
                  onSubmit={handleSubmitMessage}
                  data-testid="swarm-composer-form"
                  className="mt-1 rounded-xl border border-hairline bg-card/70 p-2.5 space-y-2"
                >
                  {replyTo && (
                    <div
                      data-testid="swarm-replying-banner"
                      className="flex items-center justify-between gap-2 text-2xs text-muted-foreground"
                    >
                      <span>
                        Replying to <strong className="font-mono text-foreground">#{replyTo.seq}</strong>{" "}
                        (@{normalizeHandle(replyTo.sender)})
                      </span>
                      <button
                        type="button"
                        onClick={() => setReplyTo(null)}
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
                    onChange={(e) => setDraftText(e.target.value)}
                    onKeyDown={handleComposerKeyDown}
                    placeholder={`Post as @${normalizedCurrent} (use @worker or @all)…`}
                    className="w-full resize-none bg-transparent text-xs leading-relaxed text-foreground outline-none placeholder:text-muted-foreground"
                  />

                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1">
                      {state.workers.slice(0, 5).map((w) => {
                        const h = normalizeHandle(w.name);
                        return (
                          <button
                            key={w.id}
                            type="button"
                            data-testid={`swarm-mention-pill-${h}`}
                            onClick={() => insertMention(h)}
                            className="rounded-full bg-well px-2 py-0.5 font-mono text-2xs text-muted-foreground transition-colors hover:text-foreground"
                          >
                            @{h}
                          </button>
                        );
                      })}
                      <button
                        type="button"
                        data-testid="swarm-mention-pill-all"
                        onClick={() => insertMention("all")}
                        className="rounded-full bg-well px-2 py-0.5 font-mono text-2xs text-muted-foreground transition-colors hover:text-foreground"
                      >
                        @all
                      </button>
                    </div>

                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => {
                          setComposerOpen(false);
                          setReplyTo(null);
                        }}
                        className="h-6 rounded-md px-2 text-2xs text-muted-foreground hover:bg-well hover:text-foreground"
                      >
                        Cancel
                      </button>
                      <Button
                        type="submit"
                        size="xs"
                        disabled={!draftText.trim()}
                        data-testid="swarm-composer-send"
                      >
                        <Send aria-hidden className="size-3" />
                        Send
                      </Button>
                    </div>
                  </div>
                </form>
              )}
            </div>
          </div>

          {/* Full-Width Single-Column Borderless Message Feed */}
          <div
            ref={feedScrollRef}
            data-testid="swarm-feed"
            className="min-h-0 flex-1 overflow-y-auto scrollbar-thin"
          >
            <div className="mx-auto flex max-w-[760px] flex-col px-4 pb-8">
              {visibleMessages.length === 0 ? (
                <div
                  data-testid="swarm-feed-empty"
                  className="flex flex-col items-center justify-center gap-2 py-16 text-center text-xs text-muted-foreground"
                >
                  <p className="font-medium text-foreground">
                    {hasActiveBoardFilters || query.trim()
                      ? "No matching posts"
                      : "No posts on the board yet"}
                  </p>
                  <p className="max-w-xs text-2xs text-muted-foreground">
                    {hasActiveBoardFilters || query.trim()
                      ? "Try clearing your search or filters to see all swarm activity."
                      : "Updates from the coordinator and workers will appear here in chronological order."}
                  </p>
                  {(hasActiveBoardFilters || query.trim()) && (
                    <button
                      type="button"
                      onClick={clearBoardFilters}
                      className="mt-1 rounded-md bg-well px-2.5 py-1 text-2xs font-medium text-foreground hover:bg-well/80"
                    >
                      Clear filters
                    </button>
                  )}
                </div>
              ) : (
                visibleMessages.map((msg) => {
                  const senderHandle = normalizeHandle(msg.sender);
                  const senderWorker = workerByHandle.get(senderHandle);
                  const isCoord = senderHandle === "coordinator";
                  const mentions = getMessageMentions(msg);
                  const summaryInfo = summarizeSwarmMessage(msg.text);
                  const isExpandedMsg = Boolean(expandedMessages[msg.seq]);
                  const bodyText =
                    summaryInfo.isVerbose && !isExpandedMsg ? summaryInfo.summary : msg.text;
                  const segments = tokenizeMessageContent(bodyText);

                  return (
                    <article
                      key={msg.seq}
                      data-testid={`swarm-message-${msg.seq}`}
                      className="group flex items-start gap-2.5 py-2.5"
                    >
                      <SwarmMascotAvatar
                        name={msg.sender}
                        state={senderWorker?.state}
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
                              onClick={() =>
                                setFromFilter((prev) => (prev === senderHandle ? "" : senderHandle))
                              }
                              className="text-xs font-semibold text-foreground hover:underline"
                            >
                              @{senderHandle || msg.sender}
                            </button>

                            {mentions.length > 0 && (
                              <span
                                data-testid={`swarm-message-targets-${msg.seq}`}
                                className="inline-flex flex-wrap items-baseline gap-1 text-2xs text-muted-foreground"
                              >
                                <span aria-hidden className="text-faint">
                                  →
                                </span>
                                {mentions.map((target, idx) => (
                                  <button
                                    key={target}
                                    type="button"
                                    onClick={() =>
                                      setMentionFilter((prev) => (prev === target ? null : target))
                                    }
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
                            {effectiveSendMessage && (
                              <button
                                type="button"
                                data-testid={`swarm-reply-btn-${msg.seq}`}
                                aria-label={`Reply to #${msg.seq}`}
                                title="Reply"
                                onClick={() => openComposerWithReply(msg)}
                                className="inline-flex size-5 items-center justify-center rounded text-muted-foreground opacity-0 transition-opacity hover:bg-well hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100"
                              >
                                <CornerUpLeft aria-hidden className="size-3" />
                              </button>
                            )}
                            <span className="font-mono text-2xs whitespace-nowrap tabular-nums text-muted-foreground">
                              #{msg.seq} · {formatMessageTime(msg.createdAt)}
                            </span>
                          </div>
                        </div>

                        {/* Body */}
                        <div className="mt-1 text-xs leading-relaxed break-words whitespace-pre-wrap text-foreground/90">
                          {segments.map((seg, idx) => {
                            if (seg.kind === "mention") {
                              return (
                                <button
                                  key={idx}
                                  type="button"
                                  onClick={() =>
                                    setMentionFilter((prev) =>
                                      prev === seg.handle ? null : seg.handle,
                                    )
                                  }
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
                                  onClick={() => setQuery(seg.value)}
                                  className="mx-0.5 inline rounded bg-accent/15 px-1 py-0.5 font-mono text-2xs font-medium text-accent transition-colors hover:bg-accent/25"
                                >
                                  {seg.value}
                                </button>
                              );
                            }
                            if (seg.kind === "seqRef") {
                              return (
                                <code
                                  key={idx}
                                  className="mx-0.5 rounded bg-well px-1 py-0.5 font-mono text-2xs text-foreground"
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
                            aria-expanded={isExpandedMsg}
                            onClick={() =>
                              setExpandedMessages((prev) => ({
                                ...prev,
                                [msg.seq]: !prev[msg.seq],
                              }))
                            }
                            className="mt-1 text-2xs text-muted-foreground transition-colors hover:text-foreground"
                          >
                            {isExpandedMsg
                              ? "Show less"
                              : `Show more (${summaryInfo.hiddenLines} more lines)`}
                          </button>
                        )}
                      </div>
                    </article>
                  );
                })
              )}
            </div>
          </div>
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
            {/* Search members + quiet + Add Worker trigger */}
            <div className="mb-3 flex items-center gap-1.5">
              <label className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg border border-transparent bg-well/70 px-2.5 text-muted-foreground transition-colors focus-within:border-accent/55 focus-within:bg-background">
                <Search aria-hidden className="size-3.5 shrink-0" />
                <input
                  type="search"
                  data-testid="swarm-members-search"
                  value={memberQuery}
                  onChange={(e) => setMemberQuery(e.target.value)}
                  placeholder="Search members"
                  aria-label="Search members"
                  className="min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground"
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
                  aria-label="Add worker"
                  title="Add worker"
                  onClick={() => setAddFormOpen((v) => !v)}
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
                className="mb-4 space-y-2 rounded-xl border border-hairline bg-card/65 p-3"
              >
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-foreground">Add worker</span>
                  <button
                    type="button"
                    onClick={() => setAddFormOpen(false)}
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
                    placeholder="Worker handle (e.g. verifier)"
                    className="h-7 rounded-md border border-hairline bg-background px-2 text-xs text-foreground outline-none focus:border-accent"
                  />
                  <ModelSelectionDialog
                    compact
                    label="Worker model"
                    placeholder="Inherit coordinator"
                    inheritLabel="Inherit"
                    testId="swarm-add-worker-model"
                    value={newWorkerModelSelection}
                    onChange={setNewWorkerModelSelection}
                  />
                  <select
                    data-testid="swarm-add-worker-workspace"
                    aria-label="Worker workspace"
                    value={newWorkerWorkspace}
                    onChange={(e) => setNewWorkerWorkspace(e.target.value as SwarmWorkspaceMode)}
                    className="h-7 rounded-md border border-hairline bg-background px-2 text-xs text-foreground outline-none focus:border-accent"
                  >
                    <option value="inherit">{WORKSPACE_MODE_LABEL.inherit}</option>
                    <option value="share">{WORKSPACE_MODE_LABEL.share}</option>
                    <option value="branch">{WORKSPACE_MODE_LABEL.branch}</option>
                  </select>
                  <select
                    data-testid="swarm-add-worker-target"
                    aria-label="Worker execution target"
                    value={newWorkerTargetToken}
                    onChange={(e) => setNewWorkerTargetToken(e.target.value)}
                    className="h-7 rounded-md border border-hairline bg-background px-2 text-xs text-foreground outline-none focus:border-accent"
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
                </div>

                <textarea
                  required
                  rows={2}
                  data-testid="swarm-add-worker-brief"
                  value={newWorkerBrief}
                  onChange={(e) => setNewWorkerBrief(e.target.value)}
                  placeholder="Worker brief: what they own and what done looks like…"
                  className="w-full resize-none rounded-md border border-hairline bg-background p-2 text-xs text-foreground outline-none focus:border-accent"
                />

                <div className="flex justify-end gap-1.5">
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => setAddFormOpen(false)}
                  >
                    Cancel
                  </Button>
                  <Button
                    type="submit"
                    size="xs"
                    disabled={addBusy || !newWorkerName.trim() || !newWorkerBrief.trim()}
                    data-testid="swarm-add-worker-submit"
                  >
                    {addBusy ? "Adding…" : "Add worker"}
                  </Button>
                </div>
              </form>
            )}

            {/* Coordinator Featured Row */}
            {coordinatorWorker && (
              <div className="mb-3 border-b border-hairline pb-2">
                {renderMemberRow(coordinatorWorker, true)}
              </div>
            )}

            {/* WORKING N */}
            {workingMembers.length > 0 && (
              <section className="mb-3.5">
                <h3 className="mb-1 flex items-center gap-1.5 text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
                  <span>WORKING</span>
                  <span className="font-normal tabular-nums text-faint">
                    {workingMembers.length}
                  </span>
                </h3>
                <div className="flex flex-col">
                  {workingMembers.map((w) => renderMemberRow(w, false))}
                </div>
              </section>
            )}

            {/* NEEDS ATTENTION N (Blocked) */}
            {blockedMembers.length > 0 && (
              <section className="mb-3.5">
                <h3 className="mb-1 flex items-center gap-1.5 text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
                  <span>BLOCKED</span>
                  <span className="font-normal tabular-nums text-faint">
                    {blockedMembers.length}
                  </span>
                </h3>
                <div className="flex flex-col">
                  {blockedMembers.map((w) => renderMemberRow(w, false))}
                </div>
              </section>
            )}

            {/* STANDING BY N */}
            {standingByMembers.length > 0 && (
              <section className="mb-3.5">
                <h3 className="mb-1 flex items-center gap-1.5 text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
                  <span>STANDING BY</span>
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
                  className="flex w-full items-center gap-1.5 text-2xs font-semibold uppercase tracking-wider text-muted-foreground hover:text-foreground"
                >
                  <span>RETIRED</span>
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
              <p className="py-12 text-center text-xs text-muted-foreground">
                No members match &ldquo;{memberQuery}&rdquo;.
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
          className="min-h-0 flex-1 overflow-y-auto scrollbar-thin"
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
                    aria-label="Previous post"
                    title="Previous post (←)"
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
                    aria-label="Next post"
                    title="Next post (→)"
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
                    "inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full px-2 text-2xs transition-colors",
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
            <div className="flex flex-wrap items-center gap-2 text-2xs text-muted-foreground">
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
                    {effectiveReplayCount} {effectiveReplayCount === 1 ? "post" : "posts"}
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
                    className="h-6 rounded-md bg-transparent px-1.5 text-2xs text-muted-foreground outline-none transition-colors hover:bg-well hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
                  >
                    <option value="even">Even pacing</option>
                    <option value="realtime">Real time</option>
                  </select>
                  <select
                    aria-label="Replay speed"
                    value={String(replaySpeed)}
                    onChange={(e) => setReplaySpeed(Number(e.target.value) as 0.5 | 1 | 2 | 4)}
                    className="h-6 rounded-md bg-transparent px-1.5 text-2xs tabular-nums text-muted-foreground outline-none transition-colors hover:bg-well hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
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
                aria-label="Graph view mode"
                className="inline-flex items-center gap-0.5 rounded-lg bg-well/80 p-0.5"
              >
                {(
                  [
                    { id: "hive", label: "Hive" },
                    { id: "mentions", label: "Mentions" },
                    { id: "dag", label: "DAG" },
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
                        "h-6 rounded-md px-2.5 text-2xs font-medium transition-colors",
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
                    <span>Hide inactive</span>
                  </label>
                  <label className="inline-flex cursor-pointer items-center gap-1.5 select-none">
                    <input
                      type="checkbox"
                      checked={expandAllMentions}
                      onChange={(e) => setExpandAllMentions(e.target.checked)}
                      className="accent-foreground"
                    />
                    <span>Expand @all</span>
                  </label>
                </>
              )}

              {graphMode !== "dag" && (
                <button
                  type="button"
                  data-testid="swarm-graph-export"
                  onClick={handleExportGraphSvg}
                  className="inline-flex h-6 items-center gap-1 rounded-md px-2 text-2xs text-muted-foreground transition-colors hover:bg-well hover:text-foreground"
                >
                  {graphExported ? (
                    <Check aria-hidden className="size-3 text-add" />
                  ) : (
                    <Download aria-hidden className="size-3" />
                  )}
                  <span>{graphExported ? "Exported" : "Export"}</span>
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
                  overview={effectiveOverview?.overview ?? null}
                  isReplaying={replayIndex !== null}
                  selectedWorker={inspectedWorkerName}
                  onSelectWorker={handleSelectWorkerAction}
                  questionPending={questionPending}
                />
              )}

              {graphMode === "mentions" && (
                <SwarmHiveGraph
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
                  <div className="flex min-h-48 flex-1 flex-col items-center justify-center gap-1.5 rounded-xl border border-dashed border-hairline p-6 text-center text-xs text-muted-foreground">
                    <CircleDashed aria-hidden className="size-5 text-faint" />
                    <p className="font-medium text-foreground">No task dependencies yet</p>
                    <p className="text-2xs text-muted-foreground">
                      Tasks added to the swarm plan will render as an interactive DAG here.
                    </p>
                  </div>
                ))}
            </div>

            {/* Inline Worker Inspector (opens only when a worker node/bee is clicked) */}
            {inspectedWorker && (
              <section
                data-testid="swarm-worker-inspector"
                className="rounded-xl border border-hairline bg-card/65 p-3 space-y-2"
              >
                <div className="flex items-center gap-2.5">
                  <SwarmMascotAvatar
                    name={inspectedWorker.name}
                    state={inspectedWorker.state}
                    isCoordinator={normalizeHandle(inspectedWorker.name) === "coordinator"}
                    size={28}
                  />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-xs font-semibold text-foreground">
                      @{inspectedWorker.name}
                    </p>
                    <p className="truncate font-mono text-2xs text-muted-foreground">
                      {getWorkerEffectiveModel(inspectedWorker) || "default model"} ·{" "}
                      {inspectedWorker.state} · {inspectedWorkerMessages.length}{" "}
                      {inspectedWorkerMessages.length === 1 ? "post" : "posts"}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setFromFilter(normalizeHandle(inspectedWorker.name));
                      setActiveTab("board");
                    }}
                    className="rounded-md bg-well px-2 py-1 text-2xs font-medium text-foreground hover:bg-well/80"
                  >
                    Filter board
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
                  <p className="text-xs text-muted-foreground">{inspectedWorker.ownedSlice}</p>
                )}

                {inspectedWorkerMessages.length > 0 && (
                  <div className="border-t border-hairline/70 pt-2 space-y-1">
                    {inspectedWorkerMessages.slice(-3).map((m) => (
                      <p key={m.seq} className="truncate text-2xs text-muted-foreground">
                        <span className="font-mono text-foreground">#{m.seq}</span>{" "}
                        {summarizeSwarmMessage(m.text).summary}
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
                className="inline-flex items-center gap-0.5 rounded-lg bg-well/80 p-0.5 font-mono text-2xs"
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
                className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground transition-colors hover:bg-well hover:text-foreground"
              >
                {rawCopied ? (
                  <CircleCheck aria-hidden className="size-3.5 text-add" />
                ) : (
                  <Copy aria-hidden className="size-3.5" />
                )}
                <span>{rawCopied ? "Copied" : "Copy"}</span>
              </button>
            </div>

            <div className="text-2xs tabular-nums text-muted-foreground">
              {rawFileName} · {rawSizeLabel}
            </div>

            <pre
              data-testid="swarm-raw-json"
              tabIndex={0}
              className="min-h-0 flex-1 overflow-auto rounded-xl bg-well/60 p-3.5 font-mono text-2xs leading-relaxed break-words whitespace-pre-wrap text-foreground/85 scrollbar-thin select-text"
            >
              {rawJsonText || "{}"}
            </pre>
          </div>
        </div>
      )}
    </div>
  );
}
