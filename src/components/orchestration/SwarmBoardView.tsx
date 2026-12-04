/**
 * Interactive 5-Tab Swarm Board, Structured Overview, Members Telemetry,
 * Hive/Mentions/Task-DAG Graph, and Raw JSON Inspector (PRO-616 / PRO-624).
 *
 * Onyx Workbench 5-underline-tab Swarm panel layout:
 * - Tabs: Overview | Board | Members | Graph | Raw (+ header Maximize/Expand toggle)
 * - Overview: Swarm Goal header card, Running/Active status summary, Threads/Workstreams
 *   progress list, and Team/Workers roster cards with pixel-art bee mascot avatars
 * - Board: Chronological feed with filter chips (All / Mentions / Done / Decisions / Member
 *   filter / Unread), concise human-readable message cards (verbose technical payloads folded
 *   behind an expandable details toggle), quick-reply `@mention` composer, and persistent thin
 *   scrollbars
 * - Members: Clean roster table with role, model, state badge, workspace & host target,
 *   token/turn telemetry (`tabular-nums`), and inline + Add Worker / Switch Model / Kill
 * - Graph: Segmented toggle between Hive (honeycomb SVG worker grid), Mentions (directed
 *   `@mention` network graph), and Task DAG (`TaskDagDock` integrated cleanly as a sub-mode)
 * - Raw: Monospace JSON inspector of live swarm plan + board state with Copy button
 * - Inline Worker Session Inspector keeps worker details & messages inspectable right inside
 *   the Swarm panel without hunting through the left sidebar.
 */
import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import {
  Activity,
  AtSign,
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  Cloud,
  Code,
  Copy,
  CornerUpLeft,
  Cpu,
  Download,
  ExternalLink,
  FolderOpen,
  GitBranch,
  Hash,
  Hexagon,
  Hourglass,
  Laptop,
  LoaderCircle,
  Maximize2,
  Minimize2,
  Network,
  Plus,
  Search,
  Send,
  Server,
  SlidersHorizontal,
  Square,
  Trash2,
  Users,
  X,
} from "@/icons";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/chip";
import {
  SwarmHiveGraph,
  SwarmHoneycombGraph,
  SwarmMascotAvatar,
} from "@/components/orchestration/SwarmHiveGraph";
import { TaskDagDock } from "@/components/orchestration/TaskDagDock";
import { copyText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";
import { useReducedMotion } from "@/lib/reducedMotion";
import {
  extractMentions,
  filterSwarmMessages,
  filterSwarmWorkers,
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
  type SwarmMachineKind,
  type SwarmMessage,
  type SwarmOverviewTask,
  type SwarmOverviewTaskState,
  type SwarmThreadGroup,
  type SwarmThreadStatus,
  type SwarmWorker,
  type SwarmWorkerState,
} from "@/lib/swarmBoard";
import type { SwarmPlanTask, SwarmWorkspaceMode } from "@/lib/swarmClient";
import type { DagNode, DagNodeStatus, TaskDag } from "@/lib/taskDag";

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
  model?: string;
  workspaceMode: SwarmWorkspaceMode;
}

export interface SwarmBoardViewProps {
  state: SwarmBoardState;
  /** Optional explicit published overview (defaults to `state.overview`). */
  overview?: PublishedSwarmOverview | null;
  /** Optional explicit host telemetry stats (defaults to `state.hostStats`). */
  hostStats?: SwarmHostStats | null;
  /** Initial active view tab (`overview` when overview exists, else `board`; `"hive"` maps to `"graph"`). */
  initialTab?: SwarmBoardTab;
  /** Handle of the current viewer/sender when composing quick replies (defaults to `"coordinator"`). */
  currentHandle?: string;
  /** Optional swarm plan tasks to surface task count badges and synthesize Graph -> Task DAG. */
  tasks?: readonly SwarmPlanTask[];
  /** Optional explicit Task DAG rendered inside Graph -> Task DAG sub-view. */
  dag?: TaskDag | null;
  /** Optional raw snapshot payload for the Raw JSON inspector (defaults to composed live state). */
  rawPayload?: unknown;
  /** Whether this board is connected to a live Rust swarm runtime. */
  isLive?: boolean;
  /** Optional controlled maximized state for the header expand toggle. */
  expanded?: boolean;
  /** Optional callback invoked when the header expand/maximize toggle is clicked. */
  onToggleExpand?: (next: boolean) => void;
  /** Called when the user submits a message from the quick-reply / `@worker` composer. */
  onSendMessage?: (draft: SwarmMessageDraft) => void;
  /** Called when the user marks the board read up to the latest message seq. */
  onMarkRead?: (upToSeq: number) => void;
  /** Called when a user clicks a worker card/row to inspect or focus that worker's live tab. */
  onSelectWorker?: (worker: SwarmWorker) => void;
  /** Called when the user adds a worker inline from the roster. */
  onAddWorker?: (draft: AddWorkerDraft) => Promise<unknown> | void;
  /** Called when the user switches a worker's model inline. */
  onSwitchWorkerModel?: (name: string, model: string) => Promise<unknown> | void;
  /** Called when the user kills a worker. */
  onKillWorker?: (name: string) => Promise<unknown> | void;
  /** Optional Task DAG gate handlers when `dag` is supplied. */
  onApproveGate?: (nodeId: string, reason?: string) => void;
  onRejectGate?: (nodeId: string, reason?: string) => void;
  onStartNode?: (nodeId: string) => void;
  /** Optional callback invoked when exporting the Graph SVG (`hive` or `mentions`). */
  onExportGraphSvg?: (svgMarkup: string, mode: "hive" | "mentions") => void;
  className?: string;
}

const WORKER_STATE_META: Record<
  SwarmWorkerState,
  {
    label: string;
    icon: typeof CircleCheck;
    badgeClass: string;
    dotClass: string;
    cardClass?: string;
    pulse?: boolean;
    spin?: boolean;
  }
> = {
  working: {
    label: "Working",
    icon: LoaderCircle,
    badgeClass: "border-accent/35 bg-accent/10 text-accent",
    dotClass: "bg-accent",
    pulse: true,
    spin: true,
  },
  waiting: {
    label: "Waiting",
    icon: Hourglass,
    badgeClass: "border-hairline bg-well text-muted-foreground",
    dotClass: "bg-muted-foreground/60",
  },
  blocked: {
    label: "Blocked",
    icon: CircleAlert,
    badgeClass: "border-destructive/35 bg-destructive/10 text-destructive",
    dotClass: "bg-destructive",
    cardClass: "border-destructive/35",
  },
  done: {
    label: "Done",
    icon: CircleCheck,
    badgeClass: "border-add/35 bg-add/10 text-add",
    dotClass: "bg-add",
  },
  stopped: {
    label: "Stopped",
    icon: Square,
    badgeClass: "border-hairline bg-well text-faint",
    dotClass: "bg-faint",
    cardClass: "opacity-80",
  },
  killed: {
    label: "Killed",
    icon: CircleDashed,
    badgeClass: "border-hairline bg-well text-faint line-through",
    dotClass: "bg-faint/60",
    cardClass: "opacity-65",
  },
};

const OVERVIEW_TASK_STATE_META: Record<
  SwarmOverviewTaskState,
  { label: string; className: string }
> = {
  queued: { label: "Queued", className: "border-hairline bg-well text-muted-foreground" },
  active: { label: "Active", className: "border-accent/35 bg-accent/10 text-accent" },
  blocked: {
    label: "Blocked",
    className: "border-destructive/35 bg-destructive/10 text-destructive",
  },
  review: { label: "Review", className: "border-warning/40 bg-warning/15 text-foreground" },
  done: { label: "Done", className: "border-add/35 bg-add/10 text-add" },
  failed: {
    label: "Failed",
    className: "border-destructive/40 bg-destructive/15 text-destructive",
  },
};

const THREAD_STATUS_META: Record<
  SwarmThreadStatus,
  { label: string; groupTitle: string; dotClass: string; badgeClass: string }
> = {
  blocked: {
    label: "Blocked",
    groupTitle: "Needs attention",
    dotClass: "bg-destructive",
    badgeClass: "border-destructive/30 bg-destructive/10 text-destructive",
  },
  active: {
    label: "Active",
    groupTitle: "Active threads",
    dotClass: "bg-accent",
    badgeClass: "border-accent/30 bg-accent/10 text-accent",
  },
  completed: {
    label: "Completed",
    groupTitle: "Completed",
    dotClass: "bg-add",
    badgeClass: "border-add/30 bg-add/10 text-add",
  },
};

const THREAD_STATUS_ORDER: readonly SwarmThreadStatus[] = ["blocked", "active", "completed"];

const WORKSPACE_MODE_LABEL: Record<SwarmWorkspaceMode, string> = {
  inherit: "shared root",
  share: "worktree",
  branch: "branch clone",
};

const DECISION_RE =
  /(?:^|\s)(\[decision\]|\[approved\]|\[rejected\]|decision:|approved\b|rejected\b|decided\b)/i;

const BOILERPLATE_MARKER_RE =
  /(<SYSTEM_MESSAGE>|Strict Ownership|MANDATORY\s+[A-Z]|Verification before posting|You have just started\.|Your assignment \(recorded on the board|```)/i;

interface WorkerTelemetry {
  tokens?: number;
  turns?: number;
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
    turns?: number;
    turnCount?: number;
    brief?: string;
    worktreePath?: string;
    lastPostSeq?: number;
  };
  return {
    tokens: typeof ext.tokens === "number" ? ext.tokens : ext.tokenCount,
    turns: typeof ext.turns === "number" ? ext.turns : ext.turnCount,
    brief: ext.brief,
    worktreePath: ext.worktreePath,
    lastPostSeq: ext.lastPostSeq,
  };
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return String(tokens);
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

  const picked = meaningful.slice(0, 2).join(" ");
  const summary = picked.length > 200 ? `${picked.slice(0, 199).trimEnd()}…` : picked || text.slice(0, 200);
  const hiddenLines = Math.max(1, lines.length - 2);
  return { summary, isVerbose: true, hiddenLines };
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
        machineTarget: owner?.machineTarget ?? { kind: "local", hostId: "local" },
      };
    });
    return { id: `${state.swarmId}-dag`, title: `${state.title} — Task DAG`, nodes };
  }

  if (overview && overview.overview.tasks.length > 0) {
    const statusMap: Record<SwarmOverviewTaskState, DagNodeStatus> = {
      queued: "pending",
      active: "running",
      blocked: "blocked",
      review: "awaiting_approval",
      done: "done",
      failed: "failed",
    };
    const nodes: DagNode[] = overview.overview.tasks.map((task) => {
      const primaryOwner = task.owners[0];
      const owner = primaryOwner ? workerMap.get(normalizeHandle(primaryOwner)) : undefined;
      return {
        id: task.id,
        title: task.title,
        description: task.note,
        kind: "task",
        status: task.state ? statusMap[task.state] : "pending",
        dependsOn: [],
        assignedWorker: primaryOwner,
        machineTarget: owner?.machineTarget ?? { kind: "local", hostId: "local" },
      };
    });
    return { id: `${state.swarmId}-overview-dag`, title: `${state.title} — Tasks`, nodes };
  }

  return null;
}

function normalizeInitialTab(
  initialTab: SwarmBoardTab | undefined,
  hasOverview: boolean,
): NormalizedSwarmTab {
  if (!initialTab) return hasOverview ? "overview" : "board";
  if (initialTab === "hive") return "graph";
  return initialTab;
}

function MachineIcon({ kind, className }: { kind: SwarmMachineKind; className?: string }) {
  if (kind === "cloud-vm") return <Cloud aria-hidden className={className} />;
  if (kind === "ssh") return <Server aria-hidden className={className} />;
  return <Laptop aria-hidden className={className} />;
}

function formatShortTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toISOString().slice(11, 16);
}

function OverviewTaskCard({ task }: { task: SwarmOverviewTask }) {
  const stateMeta = task.state ? OVERVIEW_TASK_STATE_META[task.state] : null;
  const pct =
    task.progress && task.progress.total > 0
      ? Math.max(0, Math.min(100, Math.round((task.progress.done / task.progress.total) * 100)))
      : null;

  return (
    <div
      data-testid={`swarm-overview-task-${task.id}`}
      data-task-state={task.state ?? "unspecified"}
      className="flex flex-col gap-1.5 rounded-xl border border-hairline bg-card p-3 shadow-surface transition-colors hover:border-hairline-strong"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-xs font-medium text-foreground">{task.title}</span>
        {stateMeta && (
          <span
            className={cn(
              "ml-auto inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-2xs font-medium",
              stateMeta.className,
            )}
          >
            {stateMeta.label}
          </span>
        )}
      </div>

      {task.owners.length > 0 && (
        <div className="flex flex-wrap items-center gap-1">
          {task.owners.map((owner) => (
            <span
              key={owner}
              className="rounded-full border border-hairline bg-well/80 px-2 py-0.5 font-mono text-2xs text-muted-foreground"
            >
              @{normalizeHandle(owner) || owner}
            </span>
          ))}
        </div>
      )}

      {task.progress && task.progress.total > 0 && (
        <div className="flex items-center gap-2">
          <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-well">
            <div
              className={cn(
                "h-full rounded-full transition-all",
                task.state === "done"
                  ? "bg-add"
                  : task.state === "failed" || task.state === "blocked"
                    ? "bg-destructive"
                    : "bg-accent",
              )}
              style={{ width: `${pct ?? 0}%` }}
            />
          </div>
          <span className="font-mono text-2xs tabular-nums text-muted-foreground">
            {task.progress.done}/{task.progress.total}
          </span>
        </div>
      )}

      {task.note && <p className="text-2xs leading-relaxed text-muted-foreground">{task.note}</p>}
    </div>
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
  onSendMessage,
  onMarkRead,
  onSelectWorker,
  onAddWorker,
  onSwitchWorkerModel,
  onKillWorker,
  onApproveGate,
  onRejectGate,
  onStartNode,
  onExportGraphSvg,
  className,
}: SwarmBoardViewProps) {
  const reduced = useReducedMotion();
  const effectiveOverview = overview !== undefined ? overview : (state.overview ?? null);
  const effectiveHostStats = hostStats !== undefined ? hostStats : (state.hostStats ?? null);

  const [activeTab, setActiveTab] = useState<NormalizedSwarmTab>(() =>
    normalizeInitialTab(initialTab, Boolean(effectiveOverview)),
  );
  const [graphMode, setGraphMode] = useState<SwarmGraphMode>(() =>
    initialTab === "hive" ? "hive" : "hive",
  );
  const [internalExpanded, setInternalExpanded] = useState(false);
  const isExpanded = controlledExpanded !== undefined ? controlledExpanded : internalExpanded;

  const [query, setQuery] = useState("");
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(null);
  const [workerFilter, setWorkerFilter] = useState<string | null>(null);
  const [mentionFilter, setMentionFilter] = useState<string | null>(null);
  const [categoryFilter, setCategoryFilter] = useState<SwarmBoardCategoryFilter>("all");
  const [onlyUnread, setOnlyUnread] = useState(false);
  const [expandedMessages, setExpandedMessages] = useState<Record<number, boolean>>({});

  // Inline worker session inspector (keeps worker inspection inside the Swarm panel)
  const [inspectedWorkerName, setInspectedWorkerName] = useState<string | null>(null);

  // Raw JSON inspector state
  const [rawScope, setRawScope] = useState<"full" | "plan" | "board">("full");
  const [rawCopied, setRawCopied] = useState(false);

  // Graph SVG export state
  const graphContainerRef = useRef<HTMLDivElement>(null);
  const [graphExported, setGraphExported] = useState(false);

  const [draftText, setDraftText] = useState("");
  const [replyTo, setReplyTo] = useState<SwarmMessage | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  // Inline roster actions state
  const [addFormOpen, setAddFormOpen] = useState(false);
  const [newWorkerName, setNewWorkerName] = useState("");
  const [newWorkerBrief, setNewWorkerBrief] = useState("");
  const [newWorkerModel, setNewWorkerModel] = useState("");
  const [newWorkerWorkspace, setNewWorkerWorkspace] = useState<SwarmWorkspaceMode>("share");
  const [addBusy, setAddBusy] = useState(false);

  const [switchingWorker, setSwitchingWorker] = useState<string | null>(null);
  const [switchModelDraft, setSwitchModelDraft] = useState("");
  const [switchBusy, setSwitchBusy] = useState(false);
  const [killingWorker, setKillingWorker] = useState<string | null>(null);

  useEffect(() => {
    if (!isExpanded || controlledExpanded !== undefined) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") setInternalExpanded(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isExpanded, controlledExpanded]);

  const handleToggleExpand = () => {
    const next = !isExpanded;
    if (controlledExpanded === undefined) setInternalExpanded(next);
    onToggleExpand?.(next);
  };

  const normalizedCurrent = normalizeHandle(currentHandle);
  const counts = useMemo(() => getSwarmStatusCounts(state), [state]);
  const threadGroups = useMemo(() => groupMessagesByThread(state), [state]);
  const visibleWorkers = useMemo(
    () => filterSwarmWorkers(state.workers, query),
    [state.workers, query],
  );

  const baseFilteredMessages = useMemo(
    () =>
      filterSwarmMessages(state, {
        query,
        worker: workerFilter ?? undefined,
        mention: mentionFilter ?? undefined,
        threadId: selectedThreadId ?? undefined,
        onlyUnread,
      }),
    [state, query, workerFilter, mentionFilter, selectedThreadId, onlyUnread],
  );

  const visibleMessages = useMemo(() => {
    if (categoryFilter === "all") return baseFilteredMessages;
    if (categoryFilter === "done") {
      return baseFilteredMessages.filter((msg) => Boolean(msg.isDone));
    }
    if (categoryFilter === "decisions") {
      return baseFilteredMessages.filter((msg) => isDecisionMessage(msg));
    }
    // "mentions"
    return baseFilteredMessages.filter((msg) => getMessageMentions(msg).length > 0);
  }, [baseFilteredMessages, categoryFilter]);

  const categoryCounts = useMemo(() => {
    let mentions = 0;
    let done = 0;
    let decisions = 0;
    for (const msg of state.messages) {
      if (getMessageMentions(msg).length > 0) mentions += 1;
      if (msg.isDone) done += 1;
      if (isDecisionMessage(msg)) decisions += 1;
    }
    return { all: state.messages.length, mentions, done, decisions };
  }, [state.messages]);

  const postsByWorker = useMemo(() => {
    const map = new Map<string, number>();
    for (const msg of state.messages) {
      const handle = normalizeHandle(msg.sender);
      map.set(handle, (map.get(handle) ?? 0) + 1);
    }
    return map;
  }, [state.messages]);

  const threadTitleById = useMemo(() => {
    const map = new Map<string, string>();
    for (const group of threadGroups) {
      map.set(group.thread.id, group.thread.title);
    }
    return map;
  }, [threadGroups]);

  const tasksByThreadId = useMemo(() => {
    const map = new Map<string, { total: number; done: number; blocked: number }>();
    for (const task of tasks ?? []) {
      const tid = task.threadId ?? "general";
      const cur = map.get(tid) ?? { total: 0, done: 0, blocked: 0 };
      cur.total += 1;
      if (task.status === "done" || task.status === "skipped") cur.done += 1;
      if (task.status === "blocked") cur.blocked += 1;
      map.set(tid, cur);
    }
    return map;
  }, [tasks]);

  const groupedThreadsByStatus = useMemo(() => {
    const buckets = new Map<SwarmThreadStatus, SwarmThreadGroup[]>();
    for (const group of threadGroups) {
      const list = buckets.get(group.thread.status) ?? [];
      list.push(group);
      buckets.set(group.thread.status, list);
    }
    return THREAD_STATUS_ORDER.map((status) => ({
      status,
      groups: buckets.get(status) ?? [],
    })).filter((section) => section.groups.length > 0);
  }, [threadGroups]);

  const effectiveDag = useMemo(
    () => dag ?? buildSynthesizedTaskDag(state, tasks, effectiveOverview),
    [dag, state, tasks, effectiveOverview],
  );

  const inspectedWorker = useMemo(() => {
    if (!inspectedWorkerName) return null;
    const key = normalizeHandle(inspectedWorkerName);
    return state.workers.find((w) => normalizeHandle(w.name) === key) ?? null;
  }, [inspectedWorkerName, state.workers]);

  const inspectedWorkerMessages = useMemo(() => {
    if (!inspectedWorker) return [];
    const handle = normalizeHandle(inspectedWorker.name);
    return state.messages.filter(
      (msg) =>
        normalizeHandle(msg.sender) === handle || getMessageMentions(msg).includes(handle),
    );
  }, [inspectedWorker, state.messages]);

  const rawJsonText = useMemo(() => {
    const data =
      rawScope === "plan"
        ? {
            swarmId: state.swarmId,
            title: state.title,
            overview: effectiveOverview,
            tasks: tasks ?? [],
            threads: state.threads,
          }
        : rawScope === "board"
          ? {
              swarmId: state.swarmId,
              lastReadSeq: state.lastReadSeq,
              messages: state.messages,
            }
          : rawPayload ?? {
              swarmId: state.swarmId,
              title: state.title,
              lastReadSeq: state.lastReadSeq,
              overview: effectiveOverview,
              hostStats: effectiveHostStats,
              workers: state.workers,
              threads: state.threads,
              tasks: tasks ?? [],
              messages: state.messages,
            };
    return JSON.stringify(data, null, 2);
  }, [rawScope, rawPayload, state, effectiveOverview, effectiveHostStats, tasks]);

  const headSeq = useMemo(
    () => state.messages.reduce((max, msg) => Math.max(max, msg.seq), state.lastReadSeq),
    [state.messages, state.lastReadSeq],
  );

  const hasActiveFilters = Boolean(
    query.trim() ||
      workerFilter ||
      mentionFilter ||
      selectedThreadId ||
      onlyUnread ||
      categoryFilter !== "all",
  );

  const clearFilters = () => {
    setQuery("");
    setWorkerFilter(null);
    setMentionFilter(null);
    setSelectedThreadId(null);
    setCategoryFilter("all");
    setOnlyUnread(false);
  };

  const handleInspectWorker = (worker: SwarmWorker, toggleBoardFilter = false) => {
    const handle = normalizeHandle(worker.name);
    if (toggleBoardFilter) {
      setWorkerFilter((prev) => (prev === handle ? null : handle));
    }
    setInspectedWorkerName((prev) => (prev === handle ? null : handle));
    onSelectWorker?.(worker);
  };

  const insertMention = (handle: string, targetReply?: SwarmMessage) => {
    const normalized = normalizeHandle(handle);
    if (!normalized) return;
    setActiveTab("board");
    if (targetReply) {
      setReplyTo(targetReply);
      const prefix = formatMentionReplyPrefix(normalized, targetReply.seq);
      setDraftText((prev) => (prev.trim().startsWith(`@${normalized}`) ? prev : `${prefix}${prev}`));
    } else {
      setDraftText((prev) => {
        const token = `@${normalized}`;
        if (!prev.trim()) return `${token} `;
        return prev.endsWith(" ") ? `${prev}${token} ` : `${prev} ${token} `;
      });
    }
    inputRef.current?.focus();
  };

  const handleSubmit = (event?: FormEvent) => {
    event?.preventDefault();
    const trimmed = draftText.trim();
    if (!trimmed) return;
    const mentions = extractMentions(trimmed);
    onSendMessage?.({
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
      handleSubmit();
      return;
    }
    if (event.key === "Escape" && replyTo) {
      event.preventDefault();
      setReplyTo(null);
    }
  };

  const handleAddWorkerSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const name = newWorkerName.trim();
    const brief = newWorkerBrief.trim();
    if (!name || !brief || !onAddWorker) return;
    setAddBusy(true);
    try {
      await onAddWorker({
        name,
        brief,
        model: newWorkerModel.trim() || undefined,
        workspaceMode: newWorkerWorkspace,
      });
      setNewWorkerName("");
      setNewWorkerBrief("");
      setNewWorkerModel("");
      setNewWorkerWorkspace("share");
      setAddFormOpen(false);
    } finally {
      setAddBusy(false);
    }
  };

  const handleSwitchModelSubmit = async (event: FormEvent, workerName: string) => {
    event.preventDefault();
    const nextModel = switchModelDraft.trim();
    if (!nextModel || !onSwitchWorkerModel) return;
    setSwitchBusy(true);
    try {
      await onSwitchWorkerModel(workerName, nextModel);
      setSwitchingWorker(null);
      setSwitchModelDraft("");
    } finally {
      setSwitchBusy(false);
    }
  };

  const handleKillWorker = async (workerName: string) => {
    if (!onKillWorker) return;
    setKillingWorker(workerName);
    try {
      await onKillWorker(workerName);
    } finally {
      setKillingWorker((curr) => (curr === workerName ? null : curr));
    }
  };

  const handleCopyRaw = () => {
    void copyText(rawJsonText)
      .then(() => {
        setRawCopied(true);
        window.setTimeout(() => setRawCopied(false), 1500);
      })
      .catch(() => {});
  };

  const handleExportGraphSvg = () => {
    if (graphMode !== "hive" && graphMode !== "mentions") return;
    const svgEl = graphContainerRef.current?.querySelector("svg");
    if (!svgEl) return;
    const cloned = svgEl.cloneNode(true) as SVGSVGElement;
    if (!cloned.getAttribute("xmlns")) {
      cloned.setAttribute("xmlns", "http://www.w3.org/2000/svg");
    }
    const serialized = new XMLSerializer().serializeToString(cloned);
    onExportGraphSvg?.(serialized, graphMode);
    try {
      if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
        const blob = new Blob([serialized], { type: "image/svg+xml;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = `${state.swarmId || "swarm"}-${graphMode}.svg`;
        anchor.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    } catch {
      void copyText(serialized).catch(() => {});
    }
    setGraphExported(true);
    window.setTimeout(() => setGraphExported(false), 1500);
  };

  const mentionTargets = useMemo(() => {
    const seen = new Set<string>(["coordinator", "all"]);
    const handles = ["coordinator", "all"];
    for (const w of state.workers) {
      const normalized = normalizeHandle(w.name);
      if (normalized && !seen.has(normalized)) {
        seen.add(normalized);
        handles.push(normalized);
      }
    }
    return handles;
  }, [state.workers]);

  const draftMentions = useMemo(() => new Set(extractMentions(draftText)), [draftText]);

  const mentionFilterOptions = useMemo(() => {
    const countsByHandle = new Map<string, number>();
    for (const msg of state.messages) {
      for (const handle of getMessageMentions(msg)) {
        countsByHandle.set(handle, (countsByHandle.get(handle) ?? 0) + 1);
      }
    }
    const ordered: string[] = [];
    const seen = new Set<string>();
    for (const target of mentionTargets) {
      if (!seen.has(target)) {
        seen.add(target);
        ordered.push(target);
      }
    }
    for (const handle of countsByHandle.keys()) {
      if (!seen.has(handle)) {
        seen.add(handle);
        ordered.push(handle);
      }
    }
    return ordered.map((handle) => ({
      handle,
      count: countsByHandle.get(handle) ?? 0,
    }));
  }, [mentionTargets, state.messages]);

  // Structured overview lookup: tasks by id + ungrouped tasks
  const overviewLayout = useMemo(() => {
    if (!effectiveOverview) return null;
    const taskById = new Map<string, SwarmOverviewTask>();
    for (const task of effectiveOverview.overview.tasks) {
      taskById.set(task.id, task);
    }
    const groupedIds = new Set<string>();
    const threads = effectiveOverview.overview.threads.map((thread) => {
      const items: SwarmOverviewTask[] = [];
      for (const tid of thread.tasks) {
        const found = taskById.get(tid);
        if (found) {
          groupedIds.add(tid);
          items.push(found);
        }
      }
      return { thread, tasks: items };
    });
    const ungrouped = effectiveOverview.overview.tasks.filter((t) => !groupedIds.has(t.id));
    return { threads, ungrouped };
  }, [effectiveOverview]);

  const renderAddWorkerForm = () => {
    if (!addFormOpen || !onAddWorker) return null;
    return (
      <form
        onSubmit={(event) => void handleAddWorkerSubmit(event)}
        data-testid="swarm-add-worker-form"
        className="flex flex-col gap-2 rounded-xl border border-accent/35 bg-card p-3 shadow-surface"
      >
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          <input
            type="text"
            required
            value={newWorkerName}
            onChange={(event) => setNewWorkerName(event.target.value)}
            placeholder="Worker handle (e.g. ui-tests)"
            aria-label="Worker handle"
            data-testid="swarm-add-worker-name"
            className="h-7 rounded-lg border border-hairline bg-background px-2.5 text-xs text-foreground placeholder:text-faint outline-none focus:border-ring focus:ring-2 focus:ring-ring/25"
          />
          <input
            type="text"
            value={newWorkerModel}
            onChange={(event) => setNewWorkerModel(event.target.value)}
            placeholder="Model (inherit coordinator)"
            aria-label="Worker model"
            data-testid="swarm-add-worker-model"
            className="h-7 rounded-lg border border-hairline bg-background px-2.5 text-xs text-foreground placeholder:text-faint outline-none focus:border-ring focus:ring-2 focus:ring-ring/25"
          />
          <select
            aria-label="Worker workspace mode"
            data-testid="swarm-add-worker-workspace"
            value={newWorkerWorkspace}
            onChange={(event) => setNewWorkerWorkspace(event.target.value as SwarmWorkspaceMode)}
            className="h-7 rounded-lg border border-hairline bg-background px-2 text-xs text-foreground outline-none focus:border-ring focus:ring-2 focus:ring-ring/25"
          >
            <option value="inherit">Shared workspace (inherit)</option>
            <option value="share">Isolated worktree (share)</option>
            <option value="branch">Branch clone (branch)</option>
          </select>
        </div>
        <div className="flex items-end gap-2">
          <textarea
            rows={2}
            required
            value={newWorkerBrief}
            onChange={(event) => setNewWorkerBrief(event.target.value)}
            placeholder="Assignment brief: owned files and done criteria…"
            aria-label="Worker brief"
            data-testid="swarm-add-worker-brief"
            className="min-h-12 flex-1 resize-none rounded-lg border border-hairline bg-background px-2.5 py-1.5 text-xs text-foreground placeholder:text-faint outline-none focus:border-ring focus:ring-2 focus:ring-ring/25"
          />
          <div className="flex shrink-0 items-center gap-1">
            <Button type="button" size="xs" variant="ghost" onClick={() => setAddFormOpen(false)}>
              Cancel
            </Button>
            <Button
              type="submit"
              size="xs"
              variant="accent"
              disabled={addBusy || !newWorkerName.trim() || !newWorkerBrief.trim()}
              data-testid="swarm-add-worker-submit"
            >
              {addBusy ? "Adding…" : "Spawn"}
            </Button>
          </div>
        </div>
      </form>
    );
  };

  const renderWorkerCard = (worker: SwarmWorker, compact = false) => {
    const meta = WORKER_STATE_META[worker.state];
    const StateIcon = meta.icon;
    const handle = normalizeHandle(worker.name);
    const isSelected = workerFilter === handle || inspectedWorkerName === handle;
    const isCoordinator = handle === "coordinator";
    const isKilled = worker.state === "killed";
    const effectiveModel = getWorkerEffectiveModel(worker);
    const workspaceMode = getWorkerWorkspaceMode(worker);
    const isSwitching = switchingWorker === worker.name;
    const showRole = worker.role && normalizeHandle(worker.role) !== handle;

    return (
      <div
        key={worker.id}
        data-testid={`swarm-worker-card-${worker.name}`}
        className={cn(
          "flex flex-col gap-2 rounded-xl border shadow-surface transition-all",
          compact ? "p-2" : "p-3",
          isSelected
            ? "border-accent/60 bg-selected ring-1 ring-accent/20"
            : cn("border-hairline bg-card hover:border-hairline-strong", meta.cardClass),
        )}
      >
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <SwarmMascotAvatar
              state={worker.state}
              isCoordinator={isCoordinator}
              size={compact ? 22 : 26}
            />
            <div className="min-w-0">
              <button
                type="button"
                onClick={() => handleInspectWorker(worker, true)}
                className="inline-flex max-w-full items-center gap-1.5 text-left text-xs font-semibold text-foreground transition-colors hover:text-accent"
                title={
                  worker.tabId
                    ? `Inspect @${worker.name} & focus worker tab`
                    : `Inspect @${worker.name} & filter feed`
                }
              >
                <span
                  aria-hidden
                  data-testid={`swarm-worker-dot-${worker.name}`}
                  className={cn(
                    "size-2 shrink-0 rounded-full",
                    meta.dotClass,
                    meta.pulse && !reduced && "animate-pulse-soft",
                  )}
                />
                <span className="truncate">@{worker.name}</span>
                {worker.tabId && (
                  <ExternalLink aria-hidden className="size-2.5 shrink-0 text-muted-foreground" />
                )}
              </button>
              {showRole && <p className="truncate text-2xs text-faint">{worker.role}</p>}
            </div>
          </div>
          <span
            className={cn(
              "inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-2xs font-medium",
              meta.badgeClass,
            )}
            data-worker-state={worker.state}
          >
            {meta.pulse ? (
              <span
                aria-hidden
                data-testid={`swarm-worker-pulse-${worker.name}`}
                className={cn(
                  "size-1.5 rounded-full",
                  meta.dotClass,
                  !reduced && "animate-pulse-soft",
                )}
              />
            ) : (
              <StateIcon
                aria-hidden
                className={cn("size-2.5", meta.spin && !reduced && "animate-spin")}
              />
            )}
            {meta.label}
          </span>
        </div>

        <p
          className={cn(
            "text-2xs leading-relaxed text-muted-foreground",
            compact ? "line-clamp-1" : "line-clamp-2",
          )}
          title={worker.ownedSlice}
        >
          {worker.ownedSlice}
        </p>

        {isSwitching && onSwitchWorkerModel && (
          <form
            onSubmit={(event) => void handleSwitchModelSubmit(event, worker.name)}
            data-testid={`swarm-switch-model-form-${worker.name}`}
            className="flex items-center gap-1"
          >
            <input
              type="text"
              value={switchModelDraft}
              onChange={(event) => setSwitchModelDraft(event.target.value)}
              placeholder="Model id…"
              aria-label={`Switch model for @${worker.name}`}
              data-testid={`swarm-switch-model-input-${worker.name}`}
              className="h-6 min-w-0 flex-1 rounded-md border border-hairline bg-background px-1.5 text-2xs text-foreground outline-none focus:border-ring"
            />
            <Button
              type="submit"
              size="xs"
              variant="accent"
              disabled={switchBusy || !switchModelDraft.trim()}
              data-testid={`swarm-switch-model-save-${worker.name}`}
            >
              Save
            </Button>
            <button
              type="button"
              aria-label="Cancel model switch"
              onClick={() => {
                setSwitchingWorker(null);
                setSwitchModelDraft("");
              }}
              className="rounded p-0.5 text-muted-foreground hover:text-foreground"
            >
              <X aria-hidden className="size-3" />
            </button>
          </form>
        )}

        <div className="mt-auto flex flex-wrap items-center gap-1 border-t border-hairline/70 pt-2">
          <span
            className="inline-flex items-center gap-1 rounded-full border border-hairline bg-well/80 px-2 py-0.5 font-mono text-2xs text-muted-foreground"
            title={`Model: ${effectiveModel || "inherited"}`}
          >
            <Cpu aria-hidden className="size-2.5 shrink-0" />
            <span className="max-w-28 truncate">{effectiveModel || "inherited"}</span>
          </span>
          <span
            className="inline-flex items-center gap-1 rounded-full border border-hairline bg-well/80 px-2 py-0.5 font-mono text-2xs text-muted-foreground"
            data-machine-kind={worker.machineTarget.kind}
          >
            <MachineIcon kind={worker.machineTarget.kind} className="size-2.5 shrink-0" />
            <span className="max-w-24 truncate">
              {formatMachineTargetLabel(worker.machineTarget)}
            </span>
          </span>
          {workspaceMode && (
            <span
              data-testid={`swarm-worker-workspace-${worker.name}`}
              className="inline-flex items-center gap-1 rounded-full border border-hairline bg-well/80 px-2 py-0.5 text-2xs text-muted-foreground"
              title={`Workspace mode: ${workspaceMode}`}
            >
              {workspaceMode === "inherit" ? (
                <FolderOpen aria-hidden className="size-2.5 shrink-0" />
              ) : (
                <GitBranch aria-hidden className="size-2.5 shrink-0" />
              )}
              <span>{WORKSPACE_MODE_LABEL[workspaceMode]}</span>
            </span>
          )}

          <div className="ml-auto flex items-center gap-0.5">
            {!isKilled && onSwitchWorkerModel && (
              <button
                type="button"
                data-testid={`swarm-switch-model-btn-${worker.name}`}
                aria-label={`Switch model for @${worker.name}`}
                title={`Switch model for @${worker.name}`}
                onClick={() => {
                  setSwitchingWorker(worker.name);
                  setSwitchModelDraft(effectiveModel);
                }}
                className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-veil-raised hover:text-accent"
              >
                <SlidersHorizontal aria-hidden className="size-3" />
              </button>
            )}
            {!isKilled && !isCoordinator && onKillWorker && (
              <button
                type="button"
                data-testid={`swarm-kill-worker-btn-${worker.name}`}
                aria-label={`Kill @${worker.name}`}
                title={`Kill @${worker.name}`}
                disabled={killingWorker === worker.name}
                onClick={() => void handleKillWorker(worker.name)}
                className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive disabled:opacity-50"
              >
                <Trash2 aria-hidden className="size-3" />
              </button>
            )}
            <button
              type="button"
              onClick={() => insertMention(worker.name)}
              aria-label={`Mention @${worker.name}`}
              title={`Insert @${worker.name} in composer`}
              className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-veil-raised hover:text-accent"
            >
              <AtSign aria-hidden className="size-3" />
            </button>
          </div>
        </div>
      </div>
    );
  };

  const tabs: readonly { id: NormalizedSwarmTab; label: string; badge?: string }[] = [
    {
      id: "overview",
      label: "Overview",
      badge: effectiveOverview ? `r${effectiveOverview.revision}` : undefined,
    },
    {
      id: "board",
      label: "Board",
      badge: counts.unreadMessages > 0 ? String(counts.unreadMessages) : String(counts.totalMessages),
    },
    {
      id: "members",
      label: "Members",
      badge: String(counts.totalWorkers),
    },
    {
      id: "graph",
      label: "Graph",
    },
    {
      id: "raw",
      label: "Raw",
    },
  ];

  return (
    <section
      aria-label="Swarm board"
      data-testid="swarm-board-view"
      data-expanded={isExpanded ? "true" : "false"}
      className={cn(
        "flex h-full min-h-0 flex-col overflow-hidden rounded-xl border border-hairline bg-card text-foreground shadow-[inset_0_0_0_0.5px_var(--card-edge,var(--hairline))]",
        isExpanded && "fixed inset-4 z-50 shadow-2xl",
        className,
      )}
    >
      {/* Top Header */}
      <header className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-hairline bg-raised/60 px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2.5">
          <SwarmMascotAvatar
            isCoordinator
            state={counts.working > 0 ? "working" : counts.blocked > 0 ? "blocked" : "waiting"}
            size={28}
          />
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2 className="truncate text-sm font-semibold tracking-tight text-foreground">
                {state.title}
              </h2>
              {isLive && (
                <span
                  data-testid="swarm-live-badge"
                  className="inline-flex shrink-0 items-center gap-1 rounded-full border border-add/35 bg-add/10 px-2 py-0.5 text-2xs font-medium text-add"
                >
                  <span
                    aria-hidden
                    className={cn("size-1.5 rounded-full bg-add", !reduced && "animate-pulse-soft")}
                  />
                  Live
                </span>
              )}
            </div>
            <p className="text-2xs tabular-nums text-muted-foreground">
              {counts.totalWorkers} {counts.totalWorkers === 1 ? "member" : "members"} ·{" "}
              {counts.totalMessages} {counts.totalMessages === 1 ? "post" : "posts"}
              {threadGroups.length > 0 && (
                <>
                  {" "}
                  · {threadGroups.length} {threadGroups.length === 1 ? "thread" : "threads"}
                </>
              )}
            </p>
          </div>
        </div>

        {/* Status Summary Chips */}
        <div className="flex flex-wrap items-center gap-1.5" data-testid="swarm-status-counts">
          <Chip className="rounded-full border-accent/30 bg-accent/10 tabular-nums text-accent">
            <span
              aria-hidden
              className={cn(
                "size-1.5 rounded-full bg-accent",
                counts.working > 0 && !reduced && "animate-pulse-soft",
              )}
            />
            {counts.working} working
          </Chip>
          <Chip className="rounded-full tabular-nums text-muted-foreground">
            {counts.waiting} waiting
          </Chip>
          {counts.done > 0 && (
            <Chip className="rounded-full border-add/30 bg-add/10 tabular-nums text-add">
              {counts.done} done
            </Chip>
          )}
          {counts.blocked > 0 && (
            <Chip className="rounded-full border-destructive/35 bg-destructive/10 tabular-nums text-destructive">
              {counts.blocked} blocked
            </Chip>
          )}
          <button
            type="button"
            data-testid="swarm-unread-filter"
            aria-pressed={onlyUnread}
            onClick={() => {
              setActiveTab("board");
              setOnlyUnread((prev) => !prev);
            }}
            className={cn(
              "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-2xs font-medium tabular-nums transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
              onlyUnread
                ? "border-accent bg-accent text-accent-foreground shadow-surface"
                : counts.unreadMessages > 0
                  ? "border-accent/40 bg-accent/10 text-accent hover:bg-accent/20"
                  : "border-hairline bg-well text-muted-foreground hover:text-foreground",
            )}
          >
            <span>{counts.unreadMessages} unread</span>
          </button>
        </div>

        {/* Host Telemetry */}
        {effectiveHostStats && (
          <div
            data-testid="swarm-host-stats"
            className="flex flex-wrap items-center gap-1.5 text-2xs"
          >
            <span className="inline-flex items-center gap-1 rounded-full border border-hairline bg-well px-2 py-0.5 text-muted-foreground">
              <Activity
                aria-hidden
                className={cn(
                  "size-3",
                  effectiveHostStats.busy && "text-accent",
                  effectiveHostStats.busy && !reduced && "animate-pulse-soft",
                )}
              />
              <span className="tabular-nums">{effectiveHostStats.toolEvents} tools</span>
            </span>
            {effectiveHostStats.toolFailures > 0 && (
              <span
                data-testid="swarm-host-tool-failures"
                className="inline-flex items-center gap-1 rounded-full border border-destructive/35 bg-destructive/10 px-2 py-0.5 font-medium tabular-nums text-destructive"
              >
                {effectiveHostStats.toolFailures} failed
              </span>
            )}
            {(() => {
              const errList = Array.isArray(effectiveHostStats.errors)
                ? effectiveHostStats.errors
                : [];
              const errCount = Array.isArray(effectiveHostStats.errors)
                ? errList.length
                : effectiveHostStats.errors;
              return errCount > 0 ? (
                <span
                  data-testid="swarm-host-errors"
                  title={errList.length > 0 ? errList.join("\n") : undefined}
                  className="inline-flex items-center gap-1 rounded-full border border-destructive/35 bg-destructive/10 px-2 py-0.5 font-medium tabular-nums text-destructive"
                >
                  {errCount} err
                </span>
              ) : null;
            })()}
          </div>
        )}

        {/* Right Controls: Search + Mark read + Maximize/Expand */}
        <div className="ml-auto flex items-center gap-1.5">
          <label className="relative flex items-center">
            <Search
              aria-hidden
              className="pointer-events-none absolute left-2.5 size-3.5 text-muted-foreground"
            />
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search workers, @mentions, #seq…"
              aria-label="Search swarm board"
              data-testid="swarm-search-input"
              className="h-7 w-44 rounded-full border border-hairline bg-background pl-7 pr-2.5 text-xs text-foreground placeholder:text-faint outline-none transition-colors focus:border-ring focus:ring-2 focus:ring-ring/25 sm:w-52"
            />
          </label>
          {counts.unreadMessages > 0 && onMarkRead && (
            <Button
              size="xs"
              variant="outline"
              data-testid="swarm-mark-read"
              onClick={() => onMarkRead(headSeq)}
            >
              <Check aria-hidden />
              Mark read
            </Button>
          )}
          <button
            type="button"
            data-testid="swarm-expand-toggle"
            aria-label={isExpanded ? "Restore swarm panel size" : "Maximize swarm panel"}
            aria-pressed={isExpanded}
            title={isExpanded ? "Restore panel" : "Maximize panel"}
            onClick={handleToggleExpand}
            className={cn(
              "grid size-7 shrink-0 place-items-center rounded-full border border-hairline text-muted-foreground outline-none transition-colors hover:bg-veil-raised hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40",
              isExpanded && "border-accent/40 bg-accent/15 text-accent",
            )}
          >
            {isExpanded ? (
              <Minimize2 aria-hidden className="size-3.5" />
            ) : (
              <Maximize2 aria-hidden className="size-3.5" />
            )}
          </button>
        </div>
      </header>

      {/* Calm 5-Underline-Tab Navigation: Overview | Board | Members | Graph | Raw */}
      <div className="flex items-center justify-between gap-2 border-b border-hairline bg-card/85 px-4">
        <div
          role="tablist"
          aria-label="Swarm panel tabs"
          data-testid="swarm-board-tabs"
          className="flex items-center gap-1 overflow-x-auto scrollbar-thin"
        >
          {tabs.map((entry) => {
            const active = activeTab === entry.id;
            return (
              <button
                key={entry.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`swarm-tab-${entry.id}`}
                onClick={() => setActiveTab(entry.id)}
                className={cn(
                  "relative inline-flex shrink-0 items-center gap-1.5 border-b-2 px-2.5 py-2 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                  active
                    ? "border-accent text-foreground"
                    : "border-transparent text-muted-foreground hover:border-hairline-strong hover:text-foreground",
                )}
              >
                <span>{entry.label}</span>
                {entry.badge && (
                  <span
                    className={cn(
                      "rounded-full px-1.5 py-0.5 font-mono text-2xs tabular-nums",
                      active
                        ? "bg-accent/12 text-accent"
                        : "bg-well text-faint",
                    )}
                  >
                    {entry.badge}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {hasActiveFilters && (
            <button
              type="button"
              data-testid="swarm-clear-filters"
              onClick={clearFilters}
              className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-2xs text-muted-foreground transition-colors hover:bg-veil-raised hover:text-foreground"
            >
              <X aria-hidden className="size-3" />
              Clear filters
            </button>
          )}
          {onAddWorker && (
            <Button
              size="xs"
              variant="outline"
              data-testid="swarm-add-worker-toggle"
              onClick={() => setAddFormOpen((prev) => !prev)}
            >
              <Plus aria-hidden />
              Add Worker
            </Button>
          )}
        </div>
      </div>

      {/* Inline Add Worker Form (shown right below tabs when toggled from any tab) */}
      {addFormOpen && onAddWorker && (
        <div className="border-b border-hairline bg-well/25 px-4 py-2.5">{renderAddWorkerForm()}</div>
      )}

      {/* Main Content + Optional Inline Worker Inspector */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {/* TAB 1: OVERVIEW */}
          {activeTab === "overview" && (
            <div
              data-testid="swarm-overview-panel"
              className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto bg-background p-4 scrollbar-thin"
            >
              {/* Goal Header Card & Running Summary */}
              {effectiveOverview && overviewLayout ? (
                <div
                  data-testid="swarm-overview-goal"
                  className="flex flex-col gap-2 rounded-xl border border-hairline bg-card p-4 shadow-surface"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <SwarmMascotAvatar
                        isCoordinator
                        state={counts.working > 0 ? "working" : "waiting"}
                        size={26}
                      />
                      <h3 className="text-sm font-semibold text-foreground">
                        {effectiveOverview.overview.goal?.title || state.title}
                      </h3>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <span
                        data-testid="swarm-overview-revision"
                        className="rounded-full border border-accent/35 bg-accent/10 px-2 py-0.5 font-mono text-2xs font-medium tabular-nums text-accent"
                      >
                        rev #{effectiveOverview.revision}
                      </span>
                      <span className="rounded-full border border-hairline bg-well px-2 py-0.5 font-mono text-2xs tabular-nums text-muted-foreground">
                        {effectiveOverview.source} · {formatShortTime(effectiveOverview.updatedAt)}
                      </span>
                    </div>
                  </div>
                  {effectiveOverview.overview.goal?.line && (
                    <p className="text-xs leading-relaxed text-muted-foreground">
                      {effectiveOverview.overview.goal.line}
                    </p>
                  )}
                </div>
              ) : (
                <div
                  data-testid="swarm-overview-empty"
                  className="flex flex-col gap-2 rounded-xl border border-dashed border-hairline bg-card/60 p-4"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-foreground">
                      {state.title} — No structured overview published yet
                    </span>
                    <span className="rounded-full border border-hairline bg-well px-2 py-0.5 font-mono text-2xs tabular-nums text-muted-foreground">
                      {counts.working} active · {counts.waiting} waiting
                    </span>
                  </div>
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    Verified goal and task progress appear once{" "}
                    <code className="rounded border border-hairline bg-well px-1 py-0.5 font-mono text-2xs text-foreground">
                      @coordinator
                    </code>{" "}
                    calls{" "}
                    <code className="rounded border border-hairline bg-well px-1 py-0.5 font-mono text-2xs text-foreground">
                      publish_overview
                    </code>
                    . Completion state is never inferred from idle status or chat prose.
                  </p>
                </div>
              )}

              {/* Running / Active Status Summary Bar */}
              <div
                data-testid="swarm-overview-summary"
                className="grid grid-cols-2 gap-2.5 sm:grid-cols-4"
              >
                <div className="rounded-xl border border-hairline bg-card px-3 py-2.5 shadow-surface">
                  <div className="text-2xs text-muted-foreground">Active workers</div>
                  <div className="mt-0.5 text-sm font-semibold tabular-nums text-accent">
                    {counts.working}
                    <span className="ml-1 text-2xs font-normal text-muted-foreground">
                      / {counts.totalWorkers}
                    </span>
                  </div>
                </div>
                <div className="rounded-xl border border-hairline bg-card px-3 py-2.5 shadow-surface">
                  <div className="text-2xs text-muted-foreground">Waiting / Done</div>
                  <div className="mt-0.5 text-sm font-semibold tabular-nums text-foreground">
                    {counts.waiting}
                    <span className="mx-1 text-faint">/</span>
                    <span className="text-add">{counts.done}</span>
                  </div>
                </div>
                <div className="rounded-xl border border-hairline bg-card px-3 py-2.5 shadow-surface">
                  <div className="text-2xs text-muted-foreground">Threads</div>
                  <div className="mt-0.5 text-sm font-semibold tabular-nums text-foreground">
                    {threadGroups.length}
                  </div>
                </div>
                <div className="rounded-xl border border-hairline bg-card px-3 py-2.5 shadow-surface">
                  <div className="text-2xs text-muted-foreground">Board posts</div>
                  <div className="mt-0.5 text-sm font-semibold tabular-nums text-foreground">
                    {counts.totalMessages}
                    {counts.unreadMessages > 0 && (
                      <span className="ml-1.5 text-2xs font-medium text-accent">
                        ({counts.unreadMessages} new)
                      </span>
                    )}
                  </div>
                </div>
              </div>

              {/* Structured Overview Threads & Tasks */}
              {overviewLayout && (
                <>
                  {overviewLayout.threads.map(({ thread, tasks: threadTasks }) => (
                    <section
                      key={thread.id}
                      data-testid={`swarm-overview-thread-${thread.id}`}
                      className="flex flex-col gap-2.5 rounded-xl border border-hairline bg-well/25 p-3.5"
                    >
                      <div className="flex flex-col gap-0.5">
                        <h3 className="text-xs font-semibold text-foreground">{thread.title}</h3>
                        {thread.goal && (
                          <p className="text-2xs text-muted-foreground">{thread.goal}</p>
                        )}
                      </div>
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        {threadTasks.map((task) => (
                          <OverviewTaskCard key={task.id} task={task} />
                        ))}
                      </div>
                    </section>
                  ))}

                  {overviewLayout.ungrouped.length > 0 && (
                    <section
                      data-testid="swarm-overview-ungrouped"
                      className="flex flex-col gap-2"
                    >
                      <span className="text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
                        Tasks
                      </span>
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        {overviewLayout.ungrouped.map((task) => (
                          <OverviewTaskCard key={task.id} task={task} />
                        ))}
                      </div>
                    </section>
                  )}
                </>
              )}

              {/* Threads / Workstreams Progress List */}
              {threadGroups.length > 0 && (
                <section
                  data-testid="swarm-overview-workstreams"
                  className="flex flex-col gap-2"
                >
                  <div className="flex items-center justify-between">
                    <span className="text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
                      Threads &amp; Workstreams
                    </span>
                    <span className="font-mono text-2xs tabular-nums text-faint">
                      {threadGroups.length}
                    </span>
                  </div>
                  <div className="flex flex-col gap-2">
                    {threadGroups.map((group) => {
                      const statusMeta = THREAD_STATUS_META[group.thread.status];
                      const taskStats = tasksByThreadId.get(group.thread.id);
                      const pct =
                        taskStats && taskStats.total > 0
                          ? Math.round((taskStats.done / taskStats.total) * 100)
                          : group.thread.status === "completed"
                            ? 100
                            : 0;
                      return (
                        <button
                          key={group.thread.id}
                          type="button"
                          onClick={() => {
                            setSelectedThreadId(group.thread.id);
                            setActiveTab("board");
                          }}
                          className="flex flex-col gap-1.5 rounded-xl border border-hairline bg-card p-3 text-left shadow-surface transition-colors hover:border-hairline-strong"
                        >
                          <div className="flex items-center gap-2">
                            <span
                              aria-hidden
                              className={cn("size-2 shrink-0 rounded-full", statusMeta.dotClass)}
                            />
                            <span className="truncate text-xs font-medium text-foreground">
                              {group.thread.title}
                            </span>
                            <span
                              className={cn(
                                "ml-auto shrink-0 rounded-full border px-2 py-0.5 text-2xs font-medium",
                                statusMeta.badgeClass,
                              )}
                            >
                              {statusMeta.label}
                            </span>
                          </div>
                          {taskStats && taskStats.total > 0 && (
                            <div className="flex items-center gap-2">
                              <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-well">
                                <div
                                  className={cn(
                                    "h-full rounded-full",
                                    group.thread.status === "completed" ? "bg-add" : "bg-accent",
                                  )}
                                  style={{ width: `${pct}%` }}
                                />
                              </div>
                              <span className="font-mono text-2xs tabular-nums text-muted-foreground">
                                {taskStats.done}/{taskStats.total} tasks
                              </span>
                            </div>
                          )}
                          <div className="flex items-center gap-2 text-2xs text-faint tabular-nums">
                            <span>{group.messages.length} msgs</span>
                            <span aria-hidden>·</span>
                            <span>{group.participants.length} agents</span>
                            {group.unreadCount > 0 && (
                              <span className="ml-auto font-medium text-accent">
                                {group.unreadCount} unread
                              </span>
                            )}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </section>
              )}

              {/* Team / Workers Roster Cards */}
              <section className="flex flex-col gap-2">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-1.5">
                    <Users aria-hidden className="size-3.5 text-muted-foreground" />
                    <span className="text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
                      Team &amp; Workers
                    </span>
                    <span className="rounded-full bg-well px-1.5 py-0.5 font-mono text-2xs tabular-nums text-faint">
                      {visibleWorkers.length}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setActiveTab("members")}
                    className="text-2xs font-medium text-muted-foreground transition-colors hover:text-foreground"
                  >
                    View table →
                  </button>
                </div>
                <div
                  className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3"
                  data-testid="swarm-worker-roster"
                >
                  {visibleWorkers.map((worker) => renderWorkerCard(worker))}
                  {visibleWorkers.length === 0 && (
                    <p className="col-span-full py-2 text-xs text-muted-foreground">
                      No workers match "{query}".
                    </p>
                  )}
                </div>
              </section>
            </div>
          )}

          {/* TAB 2: BOARD */}
          {activeTab === "board" && (
            <div className="grid min-h-0 flex-1 grid-cols-1 md:grid-cols-[248px_1fr]">
              {/* Left Rail: Goal Threads + Compact Team Roster */}
              <aside
                aria-label="Goal threads"
                data-testid="swarm-threads-list"
                className="flex flex-col gap-2 overflow-y-auto border-b border-hairline bg-well/25 p-3 scrollbar-thin md:border-b-0 md:border-r"
              >
                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between px-1 pb-0.5">
                    <span className="text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
                      Goal Threads
                    </span>
                    <span className="font-mono text-2xs tabular-nums text-faint">
                      {threadGroups.length}
                    </span>
                  </div>

                  <button
                    type="button"
                    data-testid="swarm-thread-all"
                    aria-pressed={selectedThreadId === null}
                    onClick={() => setSelectedThreadId(null)}
                    className={cn(
                      "flex items-center justify-between rounded-lg border px-2.5 py-1.5 text-left text-xs transition-colors",
                      selectedThreadId === null
                        ? "border-hairline-strong bg-card font-medium text-foreground shadow-surface"
                        : "border-transparent text-muted-foreground hover:bg-veil-raised hover:text-foreground",
                    )}
                  >
                    <span>All threads</span>
                    <span className="rounded-full bg-well px-1.5 py-0.5 font-mono text-2xs tabular-nums text-muted-foreground">
                      {state.messages.length}
                    </span>
                  </button>

                  {groupedThreadsByStatus.map((section) => {
                    const statusMeta = THREAD_STATUS_META[section.status];
                    const showGroupHeader = groupedThreadsByStatus.length > 1;
                    return (
                      <div key={section.status} className="mt-1 flex flex-col gap-1">
                        {showGroupHeader && (
                          <div className="flex items-center justify-between px-1.5 pt-1">
                            <span className="text-2xs font-semibold uppercase tracking-wide text-faint">
                              {statusMeta.groupTitle}
                            </span>
                            <span className="font-mono text-2xs tabular-nums text-faint">
                              {section.groups.length}
                            </span>
                          </div>
                        )}
                        {section.groups.map((group) => {
                          const active = selectedThreadId === group.thread.id;
                          const taskStats = tasksByThreadId.get(group.thread.id);
                          const showGoalSubtitle =
                            group.thread.goal &&
                            group.thread.goal.trim() !== group.thread.title.trim();

                          return (
                            <button
                              key={group.thread.id}
                              type="button"
                              data-testid={`swarm-thread-${group.thread.id}`}
                              aria-pressed={active}
                              onClick={() =>
                                setSelectedThreadId((prev) =>
                                  prev === group.thread.id ? null : group.thread.id,
                                )
                              }
                              className={cn(
                                "flex flex-col gap-1 rounded-lg border px-2.5 py-2 text-left transition-all",
                                active
                                  ? "border-accent/50 bg-card text-foreground shadow-surface ring-1 ring-accent/15"
                                  : "border-transparent text-muted-foreground hover:border-hairline hover:bg-card/60 hover:text-foreground",
                              )}
                            >
                              <div className="flex items-center gap-1.5">
                                <span
                                  aria-hidden
                                  className={cn(
                                    "size-1.5 shrink-0 rounded-full",
                                    statusMeta.dotClass,
                                  )}
                                />
                                <span className="truncate text-xs font-medium text-foreground">
                                  {group.thread.title}
                                </span>
                                {group.unreadCount > 0 && (
                                  <span className="ml-auto shrink-0 rounded-full bg-accent px-1.5 py-0.5 text-2xs font-semibold tabular-nums text-accent-foreground">
                                    {group.unreadCount}
                                  </span>
                                )}
                              </div>

                              {showGoalSubtitle && (
                                <p className="truncate text-2xs text-muted-foreground">
                                  {group.thread.goal}
                                </p>
                              )}

                              <div className="flex flex-wrap items-center gap-1.5 pt-0.5 text-2xs text-faint">
                                <span className="tabular-nums">{group.messages.length} msgs</span>
                                <span aria-hidden>·</span>
                                <span className="tabular-nums">
                                  {group.participants.length} agents
                                </span>
                                {taskStats && taskStats.total > 0 && (
                                  <span
                                    data-testid={`swarm-thread-tasks-${group.thread.id}`}
                                    className="ml-auto rounded-full border border-hairline bg-well px-1.5 py-0.5 font-mono text-2xs tabular-nums text-muted-foreground"
                                  >
                                    {taskStats.done}/{taskStats.total} tasks
                                  </span>
                                )}
                                {!taskStats && (
                                  <span
                                    className={cn(
                                      "ml-auto rounded-full border px-1.5 py-0.5 text-2xs font-medium",
                                      statusMeta.badgeClass,
                                    )}
                                  >
                                    {statusMeta.label}
                                  </span>
                                )}
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    );
                  })}
                </div>

                {/* Compact Workers Section inside Board sidebar for quick click-to-filter/inspect */}
                <div className="mt-2 flex flex-col gap-1.5 border-t border-hairline pt-2.5">
                  <div className="flex items-center justify-between px-1">
                    <span className="text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
                      Members
                    </span>
                    <span className="font-mono text-2xs tabular-nums text-faint">
                      {visibleWorkers.length}
                    </span>
                  </div>
                  <div className="flex flex-col gap-1.5" data-testid="swarm-worker-roster">
                    {visibleWorkers.map((worker) => renderWorkerCard(worker, true))}
                  </div>
                </div>
              </aside>

              {/* Chronological Feed + Filter Chips + Composer */}
              <div className="flex min-h-0 flex-col bg-background">
                {/* Category & @mention Filter Chips Bar */}
                <div
                  data-testid="swarm-mention-filter-bar"
                  role="group"
                  aria-label="Filter board messages"
                  className="flex flex-wrap items-center gap-1.5 border-b border-hairline bg-well/25 px-4 py-2"
                >
                  {/* Category filter pills: All | Mentions | Done | Decisions */}
                  {(
                    [
                      { id: "all", label: "All", count: categoryCounts.all },
                      { id: "mentions", label: "Mentions", count: categoryCounts.mentions },
                      { id: "done", label: "Done", count: categoryCounts.done },
                      { id: "decisions", label: "Decisions", count: categoryCounts.decisions },
                    ] as const
                  ).map((cat) => {
                    const active = categoryFilter === cat.id && !mentionFilter && !workerFilter;
                    const catActive = categoryFilter === cat.id;
                    return (
                      <button
                        key={cat.id}
                        type="button"
                        data-testid={
                          cat.id === "all"
                            ? "swarm-mention-filter-reset"
                            : `swarm-board-filter-${cat.id}`
                        }
                        aria-pressed={cat.id === "all" ? active : catActive}
                        onClick={() => {
                          setCategoryFilter(cat.id);
                          if (cat.id === "all") {
                            setMentionFilter(null);
                            setWorkerFilter(null);
                          }
                        }}
                        className={cn(
                          "inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-2xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                          (cat.id === "all" ? active : catActive)
                            ? "border-accent/50 bg-accent/15 text-accent"
                            : "border-hairline bg-card text-muted-foreground hover:border-hairline-strong hover:text-foreground",
                        )}
                      >
                        <span>{cat.label}</span>
                        {cat.id !== "all" && cat.count > 0 && (
                          <span className="font-mono text-2xs tabular-nums text-faint">
                            {cat.count}
                          </span>
                        )}
                      </button>
                    );
                  })}

                  <span aria-hidden className="mx-0.5 h-3.5 w-px bg-hairline" />

                  {/* Member / @mention filter chips */}
                  {mentionFilterOptions.map(({ handle, count }) => {
                    const active = mentionFilter === handle;
                    return (
                      <button
                        key={handle}
                        type="button"
                        data-testid={`swarm-mention-filter-${handle}`}
                        aria-pressed={active}
                        onClick={() =>
                          setMentionFilter((prev) => (prev === handle ? null : handle))
                        }
                        className={cn(
                          "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-2xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                          active
                            ? "border-accent bg-accent text-accent-foreground shadow-surface"
                            : "border-hairline bg-card text-muted-foreground hover:border-accent/40 hover:text-foreground",
                        )}
                      >
                        <span>@{handle}</span>
                        {count > 0 && (
                          <span
                            className={cn(
                              "font-mono text-2xs tabular-nums",
                              active ? "text-accent-foreground/80" : "text-faint",
                            )}
                          >
                            {count}
                          </span>
                        )}
                      </button>
                    );
                  })}

                  {(workerFilter || mentionFilter) && (
                    <div className="ml-auto flex flex-wrap items-center gap-1.5 text-2xs">
                      {workerFilter && (
                        <button
                          type="button"
                          data-testid="active-worker-filter"
                          onClick={() => setWorkerFilter(null)}
                          className="inline-flex items-center gap-1 rounded-full border border-accent/35 bg-accent/10 px-2 py-0.5 font-medium text-accent transition-colors hover:bg-accent/20"
                        >
                          worker: @{workerFilter}
                          <X aria-hidden className="size-2.5" />
                        </button>
                      )}
                      {mentionFilter && (
                        <button
                          type="button"
                          data-testid="active-mention-filter"
                          onClick={() => setMentionFilter(null)}
                          className="inline-flex items-center gap-1 rounded-full border border-mention/40 bg-mention/10 px-2 py-0.5 font-medium text-mention transition-colors hover:bg-mention/20"
                        >
                          mention: @{mentionFilter}
                          <X aria-hidden className="size-2.5" />
                        </button>
                      )}
                    </div>
                  )}
                </div>

                {/* Message Feed */}
                <div
                  className="flex-1 space-y-2.5 overflow-y-auto px-4 py-3.5 scrollbar-thin"
                  data-testid="swarm-message-feed"
                  role="log"
                  aria-live="polite"
                >
                  {visibleMessages.map((msg) => {
                    const isUnread = msg.seq > state.lastReadSeq;
                    const { summary, isVerbose, hiddenLines } = summarizeSwarmMessage(msg.text);
                    const detailsOpen = Boolean(expandedMessages[msg.seq]);
                    const renderedText = isVerbose && !detailsOpen ? summary : msg.text;
                    const segments = tokenizeMessageContent(renderedText);
                    const threadName = msg.threadId ? threadTitleById.get(msg.threadId) : undefined;
                    const targets = getMessageMentions(msg);
                    const isSelfAuthor = normalizeHandle(msg.sender) === normalizedCurrent;
                    const isDecision = isDecisionMessage(msg);

                    return (
                      <article
                        key={msg.seq}
                        data-testid={`swarm-message-${msg.seq}`}
                        data-unread={isUnread ? "true" : "false"}
                        className={cn(
                          "group rounded-xl border px-3.5 py-2.5 text-xs transition-colors",
                          isUnread
                            ? "border-hairline border-l-2 border-l-accent bg-accent/[0.04] shadow-surface"
                            : "border-hairline bg-card hover:border-hairline-strong",
                        )}
                      >
                        <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
                          <span className="font-mono text-2xs tabular-nums text-faint">
                            #{msg.seq}
                          </span>

                          {/* Author badge */}
                          <button
                            type="button"
                            onClick={() => setWorkerFilter(normalizeHandle(msg.sender))}
                            className={cn(
                              "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-2xs font-semibold transition-colors",
                              isSelfAuthor
                                ? "border-accent/30 bg-accent/10 text-accent hover:bg-accent/20"
                                : "border-hairline bg-well text-foreground hover:border-accent/40 hover:text-accent",
                            )}
                          >
                            @{msg.sender}
                          </button>

                          {/* Target mention badges */}
                          {targets.length > 0 && (
                            <span
                              className="inline-flex flex-wrap items-center gap-1 text-2xs text-faint"
                              data-testid={`swarm-message-targets-${msg.seq}`}
                            >
                              <span aria-hidden>→</span>
                              {targets.map((target) => (
                                <span
                                  key={target}
                                  className="rounded-full border border-mention/25 bg-mention/10 px-2 py-0.5 font-medium text-mention"
                                >
                                  @{target}
                                </span>
                              ))}
                            </span>
                          )}

                          {msg.isDone && (
                            <span className="inline-flex items-center gap-0.5 rounded-full border border-add/30 bg-add/10 px-2 py-0.5 text-2xs font-semibold text-add">
                              <Check aria-hidden className="size-2.5" />
                              DONE
                            </span>
                          )}
                          {isDecision && (
                            <span className="rounded-full border border-warning/35 bg-warning/12 px-2 py-0.5 text-2xs font-medium text-warning">
                              Decision
                            </span>
                          )}
                          {isUnread && (
                            <span className="rounded-full bg-accent/15 px-2 py-0.5 text-2xs font-semibold text-accent">
                              NEW
                            </span>
                          )}
                          {threadName && !selectedThreadId && (
                            <span className="rounded-full border border-hairline bg-well/70 px-2 py-0.5 text-2xs text-muted-foreground">
                              {threadName}
                            </span>
                          )}
                          {typeof msg.replyToSeq === "number" && (
                            <span className="font-mono text-2xs text-faint">
                              re #{msg.replyToSeq}
                            </span>
                          )}
                          <span className="ml-auto font-mono text-2xs tabular-nums text-faint">
                            {formatShortTime(msg.createdAt)}
                          </span>
                          <button
                            type="button"
                            data-testid={`swarm-reply-btn-${msg.seq}`}
                            onClick={() => insertMention(msg.sender, msg)}
                            className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-2xs text-muted-foreground transition-colors hover:bg-veil-raised hover:text-foreground"
                          >
                            <CornerUpLeft aria-hidden className="size-3" />
                            Reply
                          </button>
                        </div>

                        <p className="whitespace-pre-wrap break-words leading-relaxed text-foreground/95">
                          {segments.map((segment, index) => {
                            if (segment.kind === "mention") {
                              const isFiltered = mentionFilter === segment.handle;
                              return (
                                <button
                                  key={index}
                                  type="button"
                                  onClick={() =>
                                    setMentionFilter((prev) =>
                                      prev === segment.handle ? null : segment.handle,
                                    )
                                  }
                                  className={cn(
                                    "mx-0.5 inline-flex items-center rounded-md px-1 py-0.5 font-medium transition-colors",
                                    isFiltered
                                      ? "bg-accent text-accent-foreground"
                                      : "bg-mention/15 text-mention hover:bg-mention/25",
                                  )}
                                >
                                  {segment.value}
                                </button>
                              );
                            }
                            if (segment.kind === "channel") {
                              return (
                                <button
                                  key={index}
                                  type="button"
                                  data-channel-mention={segment.channel}
                                  onClick={() =>
                                    setQuery((prev) =>
                                      prev === segment.value ? "" : segment.value,
                                    )
                                  }
                                  className="mx-0.5 inline-flex items-center gap-0.5 rounded-md border border-accent/25 bg-well px-1.5 py-0.5 font-mono text-2xs font-medium text-foreground transition-colors hover:border-accent/50 hover:text-accent"
                                >
                                  <Hash aria-hidden className="size-2.5 text-accent" />
                                  {segment.value}
                                </button>
                              );
                            }
                            if (segment.kind === "seqRef") {
                              return (
                                <span
                                  key={index}
                                  className="rounded border border-hairline bg-well px-1 font-mono text-2xs text-muted-foreground"
                                >
                                  {segment.value}
                                </span>
                              );
                            }
                            return <span key={index}>{segment.value}</span>;
                          })}
                        </p>

                        {isVerbose && (
                          <div className="mt-2 border-t border-hairline/60 pt-1.5">
                            <button
                              type="button"
                              data-testid={`swarm-message-details-toggle-${msg.seq}`}
                              aria-expanded={detailsOpen}
                              onClick={() =>
                                setExpandedMessages((prev) => ({
                                  ...prev,
                                  [msg.seq]: !prev[msg.seq],
                                }))
                              }
                              className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-2xs font-medium text-muted-foreground transition-colors hover:bg-veil-raised hover:text-foreground"
                            >
                              {detailsOpen ? (
                                <ChevronDown aria-hidden className="size-3" />
                              ) : (
                                <ChevronRight aria-hidden className="size-3" />
                              )}
                              {detailsOpen
                                ? "Hide details"
                                : `Show details (+${hiddenLines} ${hiddenLines === 1 ? "line" : "lines"})`}
                            </button>
                          </div>
                        )}
                      </article>
                    );
                  })}

                  {visibleMessages.length === 0 && (
                    <div
                      data-testid="swarm-empty-feed"
                      className="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-hairline bg-card/50 py-10 text-center text-xs text-muted-foreground"
                    >
                      <p>No hive messages match the current filters.</p>
                      {hasActiveFilters && (
                        <Button size="xs" variant="outline" onClick={clearFilters}>
                          Reset filters
                        </Button>
                      )}
                    </div>
                  )}
                </div>

                {/* Quick-Reply / @worker Mention Composer */}
                <form
                  onSubmit={handleSubmit}
                  data-testid="swarm-composer-form"
                  className="border-t border-hairline bg-composer px-4 py-3"
                >
                  <div className="mb-2 flex flex-wrap items-center gap-1.5">
                    <span className="text-2xs font-semibold uppercase tracking-wide text-faint">
                      Mention
                    </span>
                    {mentionTargets.map((handle) => {
                      const included = draftMentions.has(handle);
                      return (
                        <button
                          key={handle}
                          type="button"
                          data-testid={`swarm-mention-pill-${handle}`}
                          aria-pressed={included}
                          onClick={() => insertMention(handle)}
                          className={cn(
                            "rounded-full border px-2 py-0.5 text-2xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                            included
                              ? "border-accent/50 bg-accent/15 text-accent"
                              : "border-hairline bg-card text-muted-foreground hover:border-accent/40 hover:text-accent",
                          )}
                        >
                          @{handle}
                        </button>
                      );
                    })}
                    {replyTo && (
                      <span
                        data-testid="swarm-replying-banner"
                        className="ml-auto inline-flex items-center gap-1.5 rounded-full border border-accent/30 bg-accent/10 px-2.5 py-0.5 text-2xs font-medium text-accent"
                      >
                        <CornerUpLeft aria-hidden className="size-2.5" />
                        Replying to #{replyTo.seq} (@{replyTo.sender})
                        <button
                          type="button"
                          aria-label="Cancel reply"
                          onClick={() => setReplyTo(null)}
                          className="rounded-full p-0.5 hover:bg-accent/20 hover:text-foreground"
                        >
                          <X aria-hidden className="size-2.5" />
                        </button>
                      </span>
                    )}
                  </div>

                  <div className="flex flex-col gap-2 rounded-2xl border border-hairline bg-card p-2.5 shadow-surface transition-colors focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/25">
                    <textarea
                      ref={inputRef}
                      rows={2}
                      value={draftText}
                      onChange={(event) => setDraftText(event.target.value)}
                      onKeyDown={handleComposerKeyDown}
                      placeholder={`Post as @${currentHandle} (use @coordinator, @all, or @worker)…`}
                      aria-label="Swarm board message"
                      data-testid="swarm-composer-input"
                      className="min-h-12 w-full resize-none bg-transparent px-1 py-0.5 text-xs leading-relaxed text-foreground placeholder:text-faint outline-none"
                    />
                    <div className="flex items-center justify-between gap-2 border-t border-hairline/70 pt-1.5">
                      <span className="text-2xs text-faint">
                        Enter to send · Shift+Enter for newline
                      </span>
                      <Button
                        type="submit"
                        size="xs"
                        variant="accent"
                        data-testid="swarm-composer-send"
                        disabled={!draftText.trim()}
                      >
                        <Send aria-hidden />
                        Send
                      </Button>
                    </div>
                  </div>
                </form>
              </div>
            </div>
          )}

          {/* TAB 3: MEMBERS */}
          {activeTab === "members" && (
            <div
              data-testid="swarm-members-panel"
              className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto bg-background p-4 scrollbar-thin"
            >
              <div className="overflow-x-auto rounded-xl border border-hairline bg-card shadow-surface scrollbar-thin">
                <table
                  data-testid="swarm-members-table"
                  className="w-full min-w-[640px] border-collapse text-left text-xs"
                >
                  <thead>
                    <tr className="border-b border-hairline bg-well/45 text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
                      <th className="px-3.5 py-2.5">Member</th>
                      <th className="px-3 py-2.5">State</th>
                      <th className="px-3 py-2.5">Model</th>
                      <th className="px-3 py-2.5">Workspace</th>
                      <th className="px-3 py-2.5 text-right">Telemetry</th>
                      <th className="px-3.5 py-2.5 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-hairline/70">
                    {visibleWorkers.map((worker) => {
                      const meta = WORKER_STATE_META[worker.state];
                      const StateIcon = meta.icon;
                      const handle = normalizeHandle(worker.name);
                      const isCoordinator = handle === "coordinator";
                      const isKilled = worker.state === "killed";
                      const effectiveModel = getWorkerEffectiveModel(worker);
                      const workspaceMode = getWorkerWorkspaceMode(worker);
                      const telemetry = getWorkerTelemetry(worker);
                      const postCount = postsByWorker.get(handle) ?? 0;
                      const isSwitching = switchingWorker === worker.name;
                      const isInspected = inspectedWorkerName === handle;

                      return (
                        <tr
                          key={worker.id}
                          data-testid={`swarm-member-row-${worker.name}`}
                          className={cn(
                            "transition-colors hover:bg-well/35",
                            isInspected && "bg-selected/70",
                          )}
                        >
                          <td className="px-3.5 py-2.5">
                            <button
                              type="button"
                              onClick={() => handleInspectWorker(worker)}
                              className="flex items-center gap-2.5 text-left outline-none focus-visible:underline"
                            >
                              <SwarmMascotAvatar
                                state={worker.state}
                                isCoordinator={isCoordinator}
                                size={24}
                              />
                              <div className="min-w-0">
                                <div className="font-semibold text-foreground">
                                  @{worker.name}
                                </div>
                                <div className="max-w-52 truncate text-2xs text-muted-foreground">
                                  {worker.role || worker.ownedSlice}
                                </div>
                              </div>
                            </button>
                          </td>

                          <td className="px-3 py-2.5">
                            <span
                              className={cn(
                                "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-2xs font-medium",
                                meta.badgeClass,
                              )}
                              data-worker-state={worker.state}
                            >
                              {meta.pulse ? (
                                <span
                                  aria-hidden
                                  className={cn(
                                    "size-1.5 rounded-full",
                                    meta.dotClass,
                                    !reduced && "animate-pulse-soft",
                                  )}
                                />
                              ) : (
                                <StateIcon
                                  aria-hidden
                                  className={cn(
                                    "size-2.5",
                                    meta.spin && !reduced && "animate-spin",
                                  )}
                                />
                              )}
                              {meta.label}
                            </span>
                          </td>

                          <td className="px-3 py-2.5">
                            {isSwitching && onSwitchWorkerModel ? (
                              <form
                                onSubmit={(event) => void handleSwitchModelSubmit(event, worker.name)}
                                data-testid={`swarm-switch-model-form-${worker.name}`}
                                className="flex items-center gap-1"
                              >
                                <input
                                  type="text"
                                  value={switchModelDraft}
                                  onChange={(event) => setSwitchModelDraft(event.target.value)}
                                  placeholder="Model id…"
                                  aria-label={`Switch model for @${worker.name}`}
                                  data-testid={`swarm-switch-model-input-${worker.name}`}
                                  className="h-6 w-32 rounded-md border border-hairline bg-background px-1.5 font-mono text-2xs text-foreground outline-none focus:border-ring"
                                />
                                <Button
                                  type="submit"
                                  size="xs"
                                  variant="accent"
                                  disabled={switchBusy || !switchModelDraft.trim()}
                                  data-testid={`swarm-switch-model-save-${worker.name}`}
                                >
                                  Save
                                </Button>
                                <button
                                  type="button"
                                  aria-label="Cancel model switch"
                                  onClick={() => {
                                    setSwitchingWorker(null);
                                    setSwitchModelDraft("");
                                  }}
                                  className="rounded p-0.5 text-muted-foreground hover:text-foreground"
                                >
                                  <X aria-hidden className="size-3" />
                                </button>
                              </form>
                            ) : (
                              <span className="inline-flex items-center gap-1 rounded-full border border-hairline bg-well/80 px-2 py-0.5 font-mono text-2xs text-muted-foreground">
                                <Cpu aria-hidden className="size-2.5 shrink-0" />
                                {effectiveModel || "inherited"}
                              </span>
                            )}
                          </td>

                          <td className="px-3 py-2.5">
                            <div className="flex flex-wrap items-center gap-1">
                              {workspaceMode && (
                                <span className="inline-flex items-center gap-1 rounded-full border border-hairline bg-well/80 px-2 py-0.5 text-2xs text-muted-foreground">
                                  {workspaceMode === "inherit" ? (
                                    <FolderOpen aria-hidden className="size-2.5 shrink-0" />
                                  ) : (
                                    <GitBranch aria-hidden className="size-2.5 shrink-0" />
                                  )}
                                  {WORKSPACE_MODE_LABEL[workspaceMode]}
                                </span>
                              )}
                              <span
                                className="inline-flex items-center gap-1 rounded-full border border-hairline bg-well/80 px-2 py-0.5 font-mono text-2xs text-muted-foreground"
                                data-machine-kind={worker.machineTarget.kind}
                              >
                                <MachineIcon
                                  kind={worker.machineTarget.kind}
                                  className="size-2.5 shrink-0"
                                />
                                {formatMachineTargetLabel(worker.machineTarget)}
                              </span>
                            </div>
                          </td>

                          <td className="px-3 py-2.5 text-right font-mono text-2xs tabular-nums text-muted-foreground">
                            <div className="flex flex-col items-end">
                              <span>
                                {telemetry.turns !== undefined
                                  ? `${telemetry.turns} turns`
                                  : `${postCount} ${postCount === 1 ? "post" : "posts"}`}
                              </span>
                              {telemetry.tokens !== undefined && (
                                <span className="text-faint">
                                  {formatCompactTokens(telemetry.tokens)} tok
                                </span>
                              )}
                              {telemetry.tokens === undefined &&
                                typeof worker.lastReadSeq === "number" && (
                                  <span className="text-faint">read #{worker.lastReadSeq}</span>
                                )}
                            </div>
                          </td>

                          <td className="px-3.5 py-2.5">
                            <div className="flex items-center justify-end gap-1">
                              {!isKilled && onSwitchWorkerModel && (
                                <button
                                  type="button"
                                  data-testid={`swarm-switch-model-btn-${worker.name}`}
                                  aria-label={`Switch model for @${worker.name}`}
                                  title={`Switch model for @${worker.name}`}
                                  onClick={() => {
                                    setSwitchingWorker(worker.name);
                                    setSwitchModelDraft(effectiveModel);
                                  }}
                                  className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-veil-raised hover:text-accent"
                                >
                                  <SlidersHorizontal aria-hidden className="size-3" />
                                </button>
                              )}
                              {!isKilled && !isCoordinator && onKillWorker && (
                                <button
                                  type="button"
                                  data-testid={`swarm-kill-worker-btn-${worker.name}`}
                                  aria-label={`Kill @${worker.name}`}
                                  title={`Kill @${worker.name}`}
                                  disabled={killingWorker === worker.name}
                                  onClick={() => void handleKillWorker(worker.name)}
                                  className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive disabled:opacity-50"
                                >
                                  <Trash2 aria-hidden className="size-3" />
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => insertMention(worker.name)}
                                aria-label={`Mention @${worker.name}`}
                                title={`Insert @${worker.name} in composer`}
                                className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-veil-raised hover:text-accent"
                              >
                                <AtSign aria-hidden className="size-3" />
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                    {visibleWorkers.length === 0 && (
                      <tr>
                        <td
                          colSpan={6}
                          className="px-4 py-8 text-center text-xs text-muted-foreground"
                        >
                          No members match "{query}".
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* TAB 4: GRAPH (Hive Honeycomb | Mentions Network | Task DAG) */}
          {activeTab === "graph" && (
            <div
              data-testid="swarm-graph-panel"
              className="flex min-h-0 flex-1 flex-col bg-background"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline bg-well/25 px-4 py-2">
                <div
                  role="group"
                  aria-label="Graph visualization mode"
                  data-testid="swarm-graph-mode-toggle"
                  className="inline-flex items-center gap-0.5 rounded-full border border-hairline bg-well p-0.5"
                >
                  {(
                    [
                      { id: "hive", label: "Hive", icon: Hexagon },
                      { id: "mentions", label: "Mentions", icon: Network },
                      { id: "dag", label: "Task DAG", icon: GitBranch },
                    ] as const
                  ).map((item) => {
                    const active = graphMode === item.id;
                    const Icon = item.icon;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        data-testid={`swarm-graph-mode-${item.id}`}
                        aria-pressed={active}
                        onClick={() => setGraphMode(item.id)}
                        className={cn(
                          "inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-2xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                          active
                            ? "bg-card text-foreground shadow-surface"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        <Icon aria-hidden className="size-3" />
                        <span>{item.label}</span>
                      </button>
                    );
                  })}
                </div>
                <div className="flex items-center gap-2">
                  <span className="text-2xs text-muted-foreground">
                    {graphMode === "hive"
                      ? "Click any cell to inspect member state"
                      : graphMode === "mentions"
                        ? "Directed @mention traffic across members"
                        : "Topological task dependency tiers"}
                  </span>
                  {(graphMode === "hive" || graphMode === "mentions") && (
                    <button
                      type="button"
                      data-testid="swarm-graph-export"
                      onClick={handleExportGraphSvg}
                      className="inline-flex items-center gap-1 rounded-full border border-hairline bg-card px-2.5 py-1 text-2xs font-medium text-muted-foreground shadow-surface transition-colors hover:border-hairline-strong hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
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
              </div>

              <div ref={graphContainerRef} className="min-h-0 flex-1 overflow-y-auto scrollbar-thin">
                {graphMode === "hive" && (
                  <SwarmHoneycombGraph
                    workers={state.workers}
                    messages={state.messages}
                    selectedWorker={inspectedWorkerName ?? workerFilter}
                    onSelectWorker={(worker) => handleInspectWorker(worker)}
                  />
                )}
                {graphMode === "mentions" && (
                  <SwarmHiveGraph
                    workers={state.workers}
                    messages={state.messages}
                    selectedWorker={inspectedWorkerName ?? workerFilter}
                    onSelectWorker={(worker) => handleInspectWorker(worker)}
                  />
                )}
                {graphMode === "dag" && (
                  <div className="p-3" data-testid="swarm-graph-dag-container">
                    {effectiveDag && effectiveDag.nodes.length > 0 ? (
                      <TaskDagDock
                        dag={effectiveDag}
                        onApproveGate={onApproveGate}
                        onRejectGate={onRejectGate}
                        onStartNode={onStartNode}
                      />
                    ) : (
                      <div
                        data-testid="swarm-graph-dag-empty"
                        className="flex min-h-56 flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-hairline bg-card/50 p-6 text-center text-xs text-muted-foreground"
                      >
                        <GitBranch aria-hidden className="size-4 text-faint" />
                        <p className="font-medium text-foreground">No task dependency graph yet</p>
                        <p className="max-w-sm text-2xs text-muted-foreground">
                          Tasks added to the swarm plan or published overview appear here as
                          topological dependency tiers.
                        </p>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* TAB 5: RAW JSON INSPECTOR */}
          {activeTab === "raw" && (
            <div
              data-testid="swarm-raw-panel"
              className="flex min-h-0 flex-1 flex-col bg-background"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline bg-well/25 px-4 py-2">
                <div className="flex items-center gap-2">
                  <Code aria-hidden className="size-3.5 text-muted-foreground" />
                  <div
                    role="group"
                    aria-label="Raw JSON scope"
                    className="inline-flex items-center gap-0.5 rounded-full border border-hairline bg-well p-0.5"
                  >
                    {(
                      [
                        { id: "full", label: "Full State" },
                        { id: "plan", label: "Plan & Tasks" },
                        { id: "board", label: "Board Feed" },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        data-testid={`swarm-raw-scope-${opt.id}`}
                        aria-pressed={rawScope === opt.id}
                        onClick={() => setRawScope(opt.id)}
                        className={cn(
                          "rounded-full px-2.5 py-0.5 text-2xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                          rawScope === opt.id
                            ? "bg-card text-foreground shadow-surface"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>
                <Button
                  size="xs"
                  variant="outline"
                  data-testid="swarm-raw-copy"
                  onClick={handleCopyRaw}
                >
                  {rawCopied ? <Check aria-hidden className="text-add" /> : <Copy aria-hidden />}
                  {rawCopied ? "Copied JSON" : "Copy JSON"}
                </Button>
              </div>
              <pre
                data-testid="swarm-raw-json"
                className="min-h-0 flex-1 overflow-auto bg-background p-4 font-mono text-2xs leading-relaxed text-foreground/90 scrollbar-thin"
              >
                {rawJsonText}
              </pre>
            </div>
          )}
        </div>

        {/* Inline Worker Session Inspector Drawer (inside the Swarm panel) */}
        {inspectedWorker && (
          <aside
            aria-label={`Worker inspector for @${inspectedWorker.name}`}
            data-testid="swarm-worker-inspector"
            className="flex w-72 shrink-0 flex-col border-l border-hairline bg-card/95 lg:w-80"
          >
            <div className="flex items-center justify-between gap-2 border-b border-hairline bg-raised/60 px-3.5 py-2.5">
              <div className="flex min-w-0 items-center gap-2">
                <SwarmMascotAvatar
                  state={inspectedWorker.state}
                  isCoordinator={normalizeHandle(inspectedWorker.name) === "coordinator"}
                  size={24}
                />
                <div className="min-w-0">
                  <div className="truncate text-xs font-semibold text-foreground">
                    @{inspectedWorker.name}
                  </div>
                  <div className="truncate text-2xs text-muted-foreground">
                    {inspectedWorker.role || WORKER_STATE_META[inspectedWorker.state].label}
                  </div>
                </div>
              </div>
              <button
                type="button"
                data-testid="swarm-worker-inspector-close"
                aria-label="Close worker inspector"
                onClick={() => setInspectedWorkerName(null)}
                className="grid size-6 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-veil-raised hover:text-foreground"
              >
                <X aria-hidden className="size-3.5" />
              </button>
            </div>

            <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3.5 text-xs scrollbar-thin">
              <div className="flex flex-wrap items-center gap-1.5">
                <span
                  className={cn(
                    "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-2xs font-medium",
                    WORKER_STATE_META[inspectedWorker.state].badgeClass,
                  )}
                >
                  {WORKER_STATE_META[inspectedWorker.state].label}
                </span>
                <span className="inline-flex items-center gap-1 rounded-full border border-hairline bg-well px-2 py-0.5 font-mono text-2xs text-muted-foreground">
                  <Cpu aria-hidden className="size-2.5" />
                  {getWorkerEffectiveModel(inspectedWorker) || "inherited"}
                </span>
                <span className="inline-flex items-center gap-1 rounded-full border border-hairline bg-well px-2 py-0.5 font-mono text-2xs text-muted-foreground">
                  <MachineIcon kind={inspectedWorker.machineTarget.kind} className="size-2.5" />
                  {formatMachineTargetLabel(inspectedWorker.machineTarget)}
                </span>
              </div>

              <div className="rounded-xl border border-hairline bg-well/40 p-2.5">
                <div className="mb-1 text-2xs font-semibold uppercase tracking-wide text-faint">
                  Owned slice
                </div>
                <p className="text-xs leading-relaxed text-foreground">
                  {inspectedWorker.ownedSlice}
                </p>
                {getWorkerTelemetry(inspectedWorker).worktreePath && (
                  <p className="mt-1.5 truncate font-mono text-2xs text-muted-foreground">
                    {getWorkerTelemetry(inspectedWorker).worktreePath}
                  </p>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => insertMention(inspectedWorker.name)}
                >
                  <AtSign aria-hidden />
                  Mention
                </Button>
                {inspectedWorker.tabId && onSelectWorker && (
                  <Button
                    size="xs"
                    variant="secondary"
                    onClick={() => onSelectWorker(inspectedWorker)}
                  >
                    <ExternalLink aria-hidden />
                    Focus session
                  </Button>
                )}
              </div>

              <div className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
                    Recent board activity
                  </span>
                  <span className="font-mono text-2xs tabular-nums text-faint">
                    {inspectedWorkerMessages.length}
                  </span>
                </div>
                {inspectedWorkerMessages.length === 0 ? (
                  <p className="rounded-lg border border-dashed border-hairline p-2.5 text-2xs text-muted-foreground">
                    No messages from or mentioning @{inspectedWorker.name} yet.
                  </p>
                ) : (
                  inspectedWorkerMessages.slice(-8).map((msg) => {
                    const { summary } = summarizeSwarmMessage(msg.text);
                    return (
                      <div
                        key={msg.seq}
                        className="rounded-lg border border-hairline bg-background p-2 text-2xs"
                      >
                        <div className="mb-0.5 flex items-center justify-between gap-1 text-faint">
                          <span className="font-medium text-foreground">@{msg.sender}</span>
                          <span className="font-mono tabular-nums">
                            #{msg.seq} · {formatShortTime(msg.createdAt)}
                          </span>
                        </div>
                        <p className="line-clamp-3 leading-relaxed text-muted-foreground">
                          {summary}
                        </p>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          </aside>
        )}
      </div>
    </section>
  );
}
