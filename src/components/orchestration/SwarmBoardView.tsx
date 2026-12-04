/**
 * Interactive Swarm Board, Structured Overview & Hive `@mention` Visualization (PRO-616 / PRO-624).
 *
 * AntiMatter V2 board layout:
 * - Board mode tabs: Overview | Board | Hive
 * - Compact Live Roster panel (Coordinator + workers, live status dot, active model, workspace mode,
 *   host telemetry, click-to-jump, and inline + Add Worker / Switch Model / Kill controls)
 * - Structured Overview tab (coordinator-published Goal, Tasks with owner chips/state/progress/notes,
 *   Threads grouping tasks, and revision badge — never fabricating completion from prose/idle status)
 * - Real-time Board feed with `@mention`, `@#channel`, and `#seq` highlighting + human composer
 * - Hive `@mention` traffic graph (`SwarmHiveGraph`)
 */
import { useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import {
  Activity,
  AtSign,
  Check,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  Cloud,
  CornerUpLeft,
  Cpu,
  ExternalLink,
  GitBranch,
  Hash,
  Hourglass,
  Laptop,
  LoaderCircle,
  MessageSquare,
  Plus,
  Search,
  Send,
  Server,
  SlidersHorizontal,
  Square,
  Trash2,
  X,
} from "@/icons";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/chip";
import { SwarmHiveGraph } from "@/components/orchestration/SwarmHiveGraph";
import { cn } from "@/lib/cn";
import {
  extractMentions,
  filterSwarmMessages,
  filterSwarmWorkers,
  formatMachineTargetLabel,
  formatMentionReplyPrefix,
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
  type SwarmThreadStatus,
  type SwarmWorker,
  type SwarmWorkerState,
} from "@/lib/swarmBoard";
import type { SwarmWorkspaceMode } from "@/lib/swarmClient";

export type SwarmBoardTab = "overview" | "board" | "hive";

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
  /** Initial active view tab (`overview` when overview exists, else `board`). */
  initialTab?: SwarmBoardTab;
  /** Handle of the current viewer/sender when composing quick replies (defaults to `"coordinator"`). */
  currentHandle?: string;
  /** Called when the user submits a message from the quick-reply / `@worker` composer. */
  onSendMessage?: (draft: SwarmMessageDraft) => void;
  /** Called when the user marks the board read up to the latest message seq. */
  onMarkRead?: (upToSeq: number) => void;
  /** Called when a user clicks a worker card/row to inspect or focus that worker's live tab. */
  onSelectWorker?: (worker: SwarmWorker) => void;
  /** Called when the user adds a worker inline from the Live Roster. */
  onAddWorker?: (draft: AddWorkerDraft) => Promise<unknown> | void;
  /** Called when the user switches a worker's model inline from the Live Roster. */
  onSwitchWorkerModel?: (name: string, model: string) => Promise<unknown> | void;
  /** Called when the user kills a worker from the Live Roster. */
  onKillWorker?: (name: string) => Promise<unknown> | void;
  className?: string;
}

const WORKER_STATE_META: Record<
  SwarmWorkerState,
  {
    label: string;
    icon: typeof CircleCheck;
    badgeClass: string;
    dotClass: string;
    spin?: boolean;
  }
> = {
  working: {
    label: "Working",
    icon: LoaderCircle,
    badgeClass: "border-accent/30 bg-accent/10 text-accent",
    dotClass: "bg-accent animate-pulse",
    spin: true,
  },
  waiting: {
    label: "Waiting",
    icon: Hourglass,
    badgeClass: "border-hairline bg-well text-muted-foreground",
    dotClass: "bg-muted-foreground",
  },
  blocked: {
    label: "Blocked",
    icon: CircleAlert,
    badgeClass: "border-destructive/30 bg-destructive/10 text-destructive",
    dotClass: "bg-destructive",
  },
  done: {
    label: "Done",
    icon: CircleCheck,
    badgeClass: "border-add/30 bg-add/10 text-add",
    dotClass: "bg-add",
  },
  stopped: {
    label: "Stopped",
    icon: Square,
    badgeClass: "border-hairline bg-well text-faint",
    dotClass: "bg-faint",
  },
  killed: {
    label: "Killed",
    icon: CircleDashed,
    badgeClass: "border-hairline bg-well text-faint line-through",
    dotClass: "bg-faint/60",
  },
};

const OVERVIEW_TASK_STATE_META: Record<
  SwarmOverviewTaskState,
  { label: string; className: string }
> = {
  queued: { label: "Queued", className: "border-hairline bg-well text-muted-foreground" },
  active: { label: "Active", className: "border-accent/30 bg-accent/10 text-accent" },
  blocked: {
    label: "Blocked",
    className: "border-destructive/30 bg-destructive/10 text-destructive",
  },
  review: { label: "Review", className: "border-warning/40 bg-warning/15 text-foreground" },
  done: { label: "Done", className: "border-add/30 bg-add/10 text-add" },
  failed: {
    label: "Failed",
    className: "border-destructive/40 bg-destructive/15 text-destructive",
  },
};

const THREAD_STATUS_DOT: Record<SwarmThreadStatus, string> = {
  active: "bg-accent",
  blocked: "bg-destructive",
  completed: "bg-add",
};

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
      className="flex flex-col gap-1.5 rounded-lg border border-hairline bg-background p-2.5"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-xs font-medium text-foreground">{task.title}</span>
        {stateMeta && (
          <span
            className={cn(
              "ml-auto inline-flex shrink-0 items-center rounded-md border px-1.5 py-0.5 text-3xs font-medium",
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
              className="rounded border border-hairline bg-well px-1.5 py-0.5 font-mono text-3xs text-muted-foreground"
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
          <span className="font-mono text-3xs tabular-nums text-muted-foreground">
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
  onSendMessage,
  onMarkRead,
  onSelectWorker,
  onAddWorker,
  onSwitchWorkerModel,
  onKillWorker,
  className,
}: SwarmBoardViewProps) {
  const effectiveOverview = overview !== undefined ? overview : (state.overview ?? null);
  const effectiveHostStats = hostStats !== undefined ? hostStats : (state.hostStats ?? null);

  const [activeTab, setActiveTab] = useState<SwarmBoardTab>(
    () => initialTab ?? (effectiveOverview ? "overview" : "board"),
  );
  const [query, setQuery] = useState("");
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(null);
  const [workerFilter, setWorkerFilter] = useState<string | null>(null);
  const [mentionFilter, setMentionFilter] = useState<string | null>(null);
  const [onlyUnread, setOnlyUnread] = useState(false);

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

  const counts = useMemo(() => getSwarmStatusCounts(state), [state]);
  const threadGroups = useMemo(() => groupMessagesByThread(state), [state]);
  const visibleWorkers = useMemo(() => filterSwarmWorkers(state.workers, query), [state.workers, query]);
  const visibleMessages = useMemo(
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

  const threadTitleById = useMemo(() => {
    const map = new Map<string, string>();
    for (const group of threadGroups) {
      map.set(group.thread.id, group.thread.title);
    }
    return map;
  }, [threadGroups]);

  const headSeq = useMemo(
    () => state.messages.reduce((max, msg) => Math.max(max, msg.seq), state.lastReadSeq),
    [state.messages, state.lastReadSeq],
  );

  const hasActiveFilters = Boolean(
    query.trim() || workerFilter || mentionFilter || selectedThreadId || onlyUnread,
  );

  const clearFilters = () => {
    setQuery("");
    setWorkerFilter(null);
    setMentionFilter(null);
    setSelectedThreadId(null);
    setOnlyUnread(false);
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

  return (
    <section
      aria-label="Swarm board"
      data-testid="swarm-board-view"
      className={cn(
        "flex h-full min-h-0 flex-col overflow-hidden rounded-xl border border-hairline bg-background text-foreground",
        className,
      )}
    >
      {/* Header & Live Status Summary */}
      <header className="flex flex-wrap items-center gap-2 border-b border-hairline bg-veil-raised/60 px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <MessageSquare aria-hidden className="size-4 shrink-0 text-accent" />
          <div className="min-w-0">
            <h2 className="truncate text-sm font-semibold text-foreground">{state.title}</h2>
            <p className="text-2xs text-muted-foreground">
              {counts.totalWorkers} {counts.totalWorkers === 1 ? "worker" : "workers"} ·{" "}
              {counts.totalMessages} {counts.totalMessages === 1 ? "post" : "posts"}
            </p>
          </div>
        </div>

        {/* Board Mode Switcher: Overview | Board | Hive */}
        <div
          role="tablist"
          aria-label="Swarm board views"
          data-testid="swarm-board-tabs"
          className="inline-flex items-center gap-0.5 rounded-lg border border-hairline bg-well p-0.5"
        >
          {(
            [
              { id: "overview", label: "Overview" },
              { id: "board", label: "Board" },
              { id: "hive", label: "Hive" },
            ] as const
          ).map((entry) => {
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
                  "inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-2xs font-medium transition-colors",
                  active
                    ? "bg-background text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <span>{entry.label}</span>
                {entry.id === "overview" && effectiveOverview && (
                  <span className="font-mono text-3xs text-faint">
                    r{effectiveOverview.revision}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-1.5" data-testid="swarm-status-counts">
          <Chip className="border-accent/30 bg-accent/10 text-accent">
            {counts.working} working
          </Chip>
          <Chip className="text-muted-foreground">{counts.waiting} waiting</Chip>
          {counts.blocked > 0 && (
            <Chip className="border-destructive/30 bg-destructive/10 text-destructive">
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
              "inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-2xs font-medium transition-colors",
              onlyUnread
                ? "border-accent bg-accent text-accent-foreground"
                : counts.unreadMessages > 0
                  ? "border-accent/40 bg-accent/10 text-accent hover:bg-accent/20"
                  : "border-hairline bg-well text-muted-foreground hover:text-foreground",
            )}
          >
            <span>{counts.unreadMessages} unread</span>
          </button>
        </div>

        {/* Host Telemetry Badge Strip */}
        {effectiveHostStats && (
          <div
            data-testid="swarm-host-stats"
            className="flex flex-wrap items-center gap-1.5 text-3xs"
          >
            <span className="inline-flex items-center gap-1 rounded-md border border-hairline bg-well px-1.5 py-0.5 text-muted-foreground">
              <Activity
                aria-hidden
                className={cn("size-2.5", effectiveHostStats.busy && "text-accent animate-pulse")}
              />
              <span className="tabular-nums">{effectiveHostStats.toolEvents} tools</span>
            </span>
            {effectiveHostStats.toolFailures > 0 && (
              <span
                data-testid="swarm-host-tool-failures"
                className="inline-flex items-center gap-1 rounded-md border border-destructive/30 bg-destructive/10 px-1.5 py-0.5 font-medium text-destructive tabular-nums"
              >
                {effectiveHostStats.toolFailures} failed
              </span>
            )}
            {(() => {
              const errList = Array.isArray(effectiveHostStats.errors) ? effectiveHostStats.errors : [];
              const errCount = Array.isArray(effectiveHostStats.errors)
                ? errList.length
                : effectiveHostStats.errors;
              return errCount > 0 ? (
                <span
                  data-testid="swarm-host-errors"
                  title={errList.length > 0 ? errList.join("\n") : undefined}
                  className="inline-flex items-center gap-1 rounded-md border border-destructive/30 bg-destructive/10 px-1.5 py-0.5 font-medium text-destructive tabular-nums"
                >
                  {errCount} err
                </span>
              ) : null;
            })()}
          </div>
        )}

        <div className="ml-auto flex items-center gap-2">
          <label className="relative flex items-center">
            <Search
              aria-hidden
              className="pointer-events-none absolute left-2 size-3.5 text-muted-foreground"
            />
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search workers, @mentions, #seq…"
              aria-label="Search swarm board"
              data-testid="swarm-search-input"
              className="h-7 w-48 rounded-md border border-hairline bg-background pl-7 pr-2 text-xs text-foreground placeholder:text-faint outline-none focus:border-ring focus:ring-2 focus:ring-ring/30"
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
        </div>
      </header>

      {/* Compact Live Roster Strip */}
      <div className="border-b border-hairline bg-well/40 px-3.5 py-2.5">
        <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
          <span className="text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
            Live Roster
          </span>
          <div className="flex items-center gap-2">
            {hasActiveFilters && (
              <button
                type="button"
                data-testid="swarm-clear-filters"
                onClick={clearFilters}
                className="inline-flex items-center gap-1 text-2xs text-muted-foreground hover:text-foreground"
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

        {/* Inline + Add Worker Form */}
        {addFormOpen && onAddWorker && (
          <form
            onSubmit={(event) => void handleAddWorkerSubmit(event)}
            data-testid="swarm-add-worker-form"
            className="mb-2.5 flex flex-col gap-2 rounded-lg border border-accent/30 bg-background p-2.5"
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
                className="h-7 rounded-md border border-hairline bg-background px-2 text-xs text-foreground placeholder:text-faint outline-none focus:border-ring"
              />
              <input
                type="text"
                value={newWorkerModel}
                onChange={(event) => setNewWorkerModel(event.target.value)}
                placeholder="Model (inherit coordinator)"
                aria-label="Worker model"
                data-testid="swarm-add-worker-model"
                className="h-7 rounded-md border border-hairline bg-background px-2 text-xs text-foreground placeholder:text-faint outline-none focus:border-ring"
              />
              <select
                aria-label="Worker workspace mode"
                data-testid="swarm-add-worker-workspace"
                value={newWorkerWorkspace}
                onChange={(event) => setNewWorkerWorkspace(event.target.value as SwarmWorkspaceMode)}
                className="h-7 rounded-md border border-hairline bg-background px-2 text-xs text-foreground outline-none focus:border-ring"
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
                className="min-h-12 flex-1 resize-none rounded-md border border-hairline bg-background px-2 py-1 text-xs text-foreground placeholder:text-faint outline-none focus:border-ring"
              />
              <div className="flex shrink-0 items-center gap-1">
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
                  variant="accent"
                  disabled={addBusy || !newWorkerName.trim() || !newWorkerBrief.trim()}
                  data-testid="swarm-add-worker-submit"
                >
                  {addBusy ? "Adding…" : "Spawn"}
                </Button>
              </div>
            </div>
          </form>
        )}

        <div
          className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4"
          data-testid="swarm-worker-roster"
        >
          {visibleWorkers.map((worker) => {
            const meta = WORKER_STATE_META[worker.state];
            const StateIcon = meta.icon;
            const handle = normalizeHandle(worker.name);
            const isSelected = workerFilter === handle;
            const isCoordinator = handle === "coordinator";
            const isKilled = worker.state === "killed";
            const effectiveModel = getWorkerEffectiveModel(worker);
            const isSwitching = switchingWorker === worker.name;

            return (
              <div
                key={worker.id}
                data-testid={`swarm-worker-card-${worker.name}`}
                className={cn(
                  "flex flex-col gap-1.5 rounded-lg border p-2.5 transition-colors",
                  isSelected
                    ? "border-accent bg-accent/5"
                    : "border-hairline bg-background hover:border-hairline-strong",
                )}
              >
                <div className="flex items-center justify-between gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      setWorkerFilter((prev) => (prev === handle ? null : handle));
                      onSelectWorker?.(worker);
                    }}
                    className="inline-flex min-w-0 items-center gap-1.5 truncate text-left text-xs font-semibold text-foreground hover:text-accent"
                    title={
                      worker.tabId
                        ? `Focus @${worker.name} tab & filter feed`
                        : `Filter feed by @${worker.name}`
                    }
                  >
                    <span
                      aria-hidden
                      data-testid={`swarm-worker-dot-${worker.name}`}
                      className={cn("size-2 shrink-0 rounded-full", meta.dotClass)}
                    />
                    <span className="truncate">@{worker.name}</span>
                    {worker.tabId && (
                      <ExternalLink
                        aria-hidden
                        className="size-2.5 shrink-0 text-muted-foreground"
                      />
                    )}
                  </button>
                  <span
                    className={cn(
                      "inline-flex shrink-0 items-center gap-1 rounded-md border px-1.5 py-0.5 text-3xs font-medium",
                      meta.badgeClass,
                    )}
                    data-worker-state={worker.state}
                  >
                    <StateIcon
                      aria-hidden
                      className={cn("size-2.5", meta.spin && "animate-spin")}
                    />
                    {meta.label}
                  </span>
                </div>

                <p className="line-clamp-2 text-2xs text-muted-foreground" title={worker.ownedSlice}>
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
                      className="h-6 min-w-0 flex-1 rounded border border-hairline bg-background px-1.5 text-2xs text-foreground outline-none focus:border-ring"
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

                <div className="mt-auto flex flex-wrap items-center gap-1 pt-0.5">
                  <span className="inline-flex items-center gap-1 rounded border border-hairline bg-well px-1.5 py-0.5 text-3xs text-muted-foreground">
                    <Cpu aria-hidden className="size-2.5" />
                    <span className="max-w-28 truncate">{effectiveModel || "inherited"}</span>
                  </span>
                  {worker.workspaceMode && (
                    <span className="inline-flex items-center gap-0.5 rounded border border-hairline bg-well px-1.5 py-0.5 font-mono text-3xs text-muted-foreground">
                      <GitBranch aria-hidden className="size-2.5" />
                      {worker.workspaceMode}
                    </span>
                  )}
                  <span
                    className="inline-flex items-center gap-1 rounded border border-hairline bg-well px-1.5 py-0.5 text-3xs text-muted-foreground"
                    data-machine-kind={worker.machineTarget.kind}
                  >
                    <MachineIcon kind={worker.machineTarget.kind} className="size-2.5" />
                    <span className="max-w-24 truncate">
                      {formatMachineTargetLabel(worker.machineTarget)}
                    </span>
                  </span>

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
                        className="inline-flex items-center rounded p-0.5 text-muted-foreground hover:bg-veil-raised hover:text-accent"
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
                        className="inline-flex items-center rounded p-0.5 text-muted-foreground hover:bg-destructive/10 hover:text-destructive disabled:opacity-50"
                      >
                        <Trash2 aria-hidden className="size-3" />
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => insertMention(worker.name)}
                      aria-label={`Mention @${worker.name}`}
                      title={`Insert @${worker.name} in composer`}
                      className="inline-flex items-center rounded p-0.5 text-muted-foreground hover:bg-veil-raised hover:text-accent"
                    >
                      <AtSign aria-hidden className="size-3" />
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
          {visibleWorkers.length === 0 && (
            <p className="col-span-full py-2 text-xs text-muted-foreground">
              No workers match "{query}".
            </p>
          )}
        </div>
      </div>

      {/* Tab Body: Overview | Board | Hive */}
      {activeTab === "overview" && (
        <div
          data-testid="swarm-overview-panel"
          className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3.5"
        >
          {!effectiveOverview || !overviewLayout ? (
            <div
              data-testid="swarm-overview-empty"
              className="flex flex-1 flex-col items-center justify-center gap-1.5 rounded-lg border border-dashed border-hairline p-6 text-center"
            >
              <p className="text-xs font-medium text-foreground">
                No structured overview published yet
              </p>
              <p className="max-w-sm text-2xs text-muted-foreground">
                The overview displays verified task facts published by{" "}
                <code className="font-mono text-foreground">@coordinator</code> via{" "}
                <code className="font-mono text-foreground">publish_overview</code>. Completion
                state is never inferred from idle status or chat prose.
              </p>
            </div>
          ) : (
            <>
              {/* Revision & Goal Header */}
              <div
                data-testid="swarm-overview-goal"
                className="flex flex-col gap-1 rounded-lg border border-hairline bg-well/40 p-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-foreground">
                    {effectiveOverview.overview.goal?.title || state.title}
                  </span>
                  <div className="flex items-center gap-1.5">
                    <span
                      data-testid="swarm-overview-revision"
                      className="rounded-md border border-accent/30 bg-accent/10 px-1.5 py-0.5 font-mono text-3xs font-medium text-accent"
                    >
                      rev #{effectiveOverview.revision}
                    </span>
                    <span className="rounded-md border border-hairline bg-background px-1.5 py-0.5 text-3xs text-muted-foreground">
                      {effectiveOverview.source} · {formatShortTime(effectiveOverview.updatedAt)}
                    </span>
                  </div>
                </div>
                {effectiveOverview.overview.goal?.line && (
                  <p className="text-2xs leading-relaxed text-muted-foreground">
                    {effectiveOverview.overview.goal.line}
                  </p>
                )}
              </div>

              {/* Threads Grouping Tasks */}
              {overviewLayout.threads.map(({ thread, tasks }) => (
                <section
                  key={thread.id}
                  data-testid={`swarm-overview-thread-${thread.id}`}
                  className="flex flex-col gap-2 rounded-lg border border-hairline bg-well/20 p-3"
                >
                  <div className="flex flex-col gap-0.5">
                    <h3 className="text-xs font-semibold text-foreground">{thread.title}</h3>
                    {thread.goal && (
                      <p className="text-2xs text-muted-foreground">{thread.goal}</p>
                    )}
                  </div>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {tasks.map((task) => (
                      <OverviewTaskCard key={task.id} task={task} />
                    ))}
                  </div>
                </section>
              ))}

              {/* Ungrouped Tasks */}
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
        </div>
      )}

      {activeTab === "hive" && (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <SwarmHiveGraph
            workers={state.workers}
            messages={state.messages}
            selectedWorker={workerFilter}
            onSelectWorker={(worker) => {
              setWorkerFilter(normalizeHandle(worker.name));
              onSelectWorker?.(worker);
            }}
          />
        </div>
      )}

      {activeTab === "board" && (
        <div className="grid min-h-0 flex-1 grid-cols-1 md:grid-cols-[200px_1fr]">
          {/* Grouped Goal Threads */}
          <aside
            aria-label="Goal threads"
            data-testid="swarm-threads-list"
            className="flex flex-col gap-1 overflow-y-auto border-b border-hairline bg-well/20 p-2.5 md:border-b-0 md:border-r"
          >
            <span className="px-1.5 pb-1 text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
              Goal Threads
            </span>
            <button
              type="button"
              data-testid="swarm-thread-all"
              onClick={() => setSelectedThreadId(null)}
              className={cn(
                "flex items-center justify-between rounded-md px-2 py-1.5 text-left text-xs transition-colors",
                selectedThreadId === null
                  ? "bg-veil-strong font-medium text-foreground"
                  : "text-muted-foreground hover:bg-veil-raised hover:text-foreground",
              )}
            >
              <span>All threads</span>
              <span className="text-2xs text-faint">{state.messages.length}</span>
            </button>

            {threadGroups.map((group) => {
              const active = selectedThreadId === group.thread.id;
              return (
                <button
                  key={group.thread.id}
                  type="button"
                  data-testid={`swarm-thread-${group.thread.id}`}
                  onClick={() =>
                    setSelectedThreadId((prev) =>
                      prev === group.thread.id ? null : group.thread.id,
                    )
                  }
                  className={cn(
                    "flex flex-col gap-0.5 rounded-md px-2 py-1.5 text-left transition-colors",
                    active
                      ? "bg-veil-strong text-foreground"
                      : "text-muted-foreground hover:bg-veil-raised hover:text-foreground",
                  )}
                >
                  <div className="flex items-center gap-1.5">
                    <span
                      aria-hidden
                      className={cn(
                        "size-1.5 shrink-0 rounded-full",
                        THREAD_STATUS_DOT[group.thread.status],
                      )}
                    />
                    <span className="truncate text-xs font-medium">{group.thread.title}</span>
                    {group.unreadCount > 0 && (
                      <span className="ml-auto shrink-0 rounded-full bg-accent px-1.5 text-3xs font-semibold text-accent-foreground">
                        {group.unreadCount}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center justify-between text-3xs text-faint">
                    <span>{group.messages.length} msgs</span>
                    <span>{group.participants.length} agents</span>
                  </div>
                </button>
              );
            })}
          </aside>

          {/* Chronological @mention & @#channel Feed + Human Composer */}
          <div className="flex min-h-0 flex-col">
            {(workerFilter || mentionFilter) && (
              <div className="flex flex-wrap items-center gap-1.5 border-b border-hairline bg-well/30 px-3 py-1.5 text-2xs">
                <span className="text-muted-foreground">Active filters:</span>
                {workerFilter && (
                  <button
                    type="button"
                    data-testid="active-worker-filter"
                    onClick={() => setWorkerFilter(null)}
                    className="inline-flex items-center gap-1 rounded-md border border-accent/30 bg-accent/10 px-1.5 py-0.5 font-medium text-accent"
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
                    className="inline-flex items-center gap-1 rounded-md border border-accent/30 bg-accent/10 px-1.5 py-0.5 font-medium text-accent"
                  >
                    mention: @{mentionFilter}
                    <X aria-hidden className="size-2.5" />
                  </button>
                )}
              </div>
            )}

            <div
              className="flex-1 space-y-2 overflow-y-auto p-3"
              data-testid="swarm-message-feed"
              role="log"
              aria-live="polite"
            >
              {visibleMessages.map((msg) => {
                const isUnread = msg.seq > state.lastReadSeq;
                const segments = tokenizeMessageContent(msg.text);
                const threadName = msg.threadId ? threadTitleById.get(msg.threadId) : undefined;
                return (
                  <article
                    key={msg.seq}
                    data-testid={`swarm-message-${msg.seq}`}
                    data-unread={isUnread ? "true" : "false"}
                    className={cn(
                      "rounded-lg border p-2.5 text-xs transition-colors",
                      isUnread
                        ? "border-accent/40 bg-accent/5"
                        : "border-hairline bg-background",
                    )}
                  >
                    <div className="mb-1 flex flex-wrap items-center gap-1.5">
                      <span className="font-mono text-2xs text-faint">#{msg.seq}</span>
                      <button
                        type="button"
                        onClick={() => setWorkerFilter(normalizeHandle(msg.sender))}
                        className="font-semibold text-foreground hover:text-accent"
                      >
                        @{msg.sender}
                      </button>
                      {msg.isDone && (
                        <span className="rounded bg-add/15 px-1.5 py-0.5 text-3xs font-semibold text-add">
                          DONE
                        </span>
                      )}
                      {isUnread && (
                        <span className="rounded bg-accent/15 px-1.5 py-0.5 text-3xs font-semibold text-accent">
                          NEW
                        </span>
                      )}
                      {threadName && (
                        <span className="rounded border border-hairline bg-well px-1.5 py-0.5 text-3xs text-muted-foreground">
                          {threadName}
                        </span>
                      )}
                      {typeof msg.replyToSeq === "number" && (
                        <span className="text-3xs text-faint">re #{msg.replyToSeq}</span>
                      )}
                      <span className="ml-auto font-mono text-3xs text-faint">
                        {formatShortTime(msg.createdAt)}
                      </span>
                      <button
                        type="button"
                        data-testid={`swarm-reply-btn-${msg.seq}`}
                        onClick={() => insertMention(msg.sender, msg)}
                        className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-2xs text-muted-foreground hover:bg-veil-raised hover:text-foreground"
                      >
                        <CornerUpLeft aria-hidden className="size-3" />
                        Reply
                      </button>
                    </div>

                    <p className="whitespace-pre-wrap break-words leading-relaxed text-foreground">
                      {segments.map((segment, index) => {
                        if (segment.kind === "mention") {
                          return (
                            <button
                              key={index}
                              type="button"
                              onClick={() =>
                                setMentionFilter((prev) =>
                                  prev === segment.handle ? null : segment.handle,
                                )
                              }
                              className="mx-0.5 inline-flex items-center rounded bg-accent/15 px-1 py-0.2 font-medium text-accent hover:bg-accent/25"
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
                              className="mx-0.5 inline-flex items-center gap-0.5 rounded border border-accent/25 bg-well px-1 py-0.2 font-mono text-2xs font-medium text-foreground hover:border-accent/50 hover:text-accent"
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
                              className="rounded bg-well px-1 font-mono text-2xs text-muted-foreground"
                            >
                              {segment.value}
                            </span>
                          );
                        }
                        return <span key={index}>{segment.value}</span>;
                      })}
                    </p>
                  </article>
                );
              })}

              {visibleMessages.length === 0 && (
                <div
                  data-testid="swarm-empty-feed"
                  className="flex flex-col items-center justify-center rounded-lg border border-dashed border-hairline py-8 text-center text-xs text-muted-foreground"
                >
                  <p>No hive messages match the current filters.</p>
                </div>
              )}
            </div>

            {/* Quick-Reply / @worker Mention Composer */}
            <form
              onSubmit={handleSubmit}
              data-testid="swarm-composer-form"
              className="border-t border-hairline bg-veil-raised/40 p-2.5"
            >
              <div className="mb-1.5 flex flex-wrap items-center gap-1">
                <span className="text-3xs font-medium text-muted-foreground">Mention:</span>
                {mentionTargets.map((handle) => (
                  <button
                    key={handle}
                    type="button"
                    data-testid={`swarm-mention-pill-${handle}`}
                    onClick={() => insertMention(handle)}
                    className="rounded border border-hairline bg-background px-1.5 py-0.5 text-3xs font-medium text-muted-foreground transition-colors hover:border-accent/40 hover:text-accent"
                  >
                    @{handle}
                  </button>
                ))}
                {replyTo && (
                  <span
                    data-testid="swarm-replying-banner"
                    className="ml-auto inline-flex items-center gap-1 rounded bg-accent/10 px-1.5 py-0.5 text-3xs text-accent"
                  >
                    Replying to #{replyTo.seq} (@{replyTo.sender})
                    <button
                      type="button"
                      aria-label="Cancel reply"
                      onClick={() => setReplyTo(null)}
                      className="hover:text-foreground"
                    >
                      <X aria-hidden className="size-2.5" />
                    </button>
                  </span>
                )}
              </div>

              <div className="flex items-end gap-2">
                <textarea
                  ref={inputRef}
                  rows={2}
                  value={draftText}
                  onChange={(event) => setDraftText(event.target.value)}
                  onKeyDown={handleComposerKeyDown}
                  placeholder={`Post as @${currentHandle} (use @coordinator, @all, or @worker)…`}
                  aria-label="Swarm board message"
                  data-testid="swarm-composer-input"
                  className="min-h-14 flex-1 resize-none rounded-lg border border-hairline bg-background px-2.5 py-1.5 text-xs text-foreground placeholder:text-faint outline-none focus:border-ring focus:ring-2 focus:ring-ring/30"
                />
                <Button
                  type="submit"
                  size="sm"
                  variant="accent"
                  data-testid="swarm-composer-send"
                  disabled={!draftText.trim()}
                >
                  <Send aria-hidden />
                  Send
                </Button>
              </div>
            </form>
          </div>
        </div>
      )}
    </section>
  );
}
