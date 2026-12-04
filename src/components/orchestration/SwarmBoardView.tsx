/**
 * Interactive Swarm Board & Hive `@mention` Visualization (PRO-616).
 *
 * Displays:
 * - Live worker roster cards (model, workspace mode, state badge, owned slice, fleet machine target)
 * - Grouped goal threads with outcome titles, task badges, unread & status grouping
 * - Chronological `@mention` hive board feed with clickable `@mention` filter chips, search, and distinct author/target badges
 * - Quick-reply & `@worker` mention composer with target pills and keyboard submit
 */
import { useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import {
  AtSign,
  Check,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  Cloud,
  CornerUpLeft,
  Cpu,
  FolderOpen,
  GitBranch,
  Hourglass,
  Laptop,
  LoaderCircle,
  MessageSquare,
  Search,
  Send,
  Server,
  Square,
  Users,
  X,
} from "@/icons";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/chip";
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
  groupMessagesByThread,
  normalizeHandle,
  tokenizeMessageContent,
  type SwarmBoardState,
  type SwarmMachineKind,
  type SwarmMessage,
  type SwarmThreadGroup,
  type SwarmThreadStatus,
  type SwarmWorker,
  type SwarmWorkerState,
} from "@/lib/swarmBoard";
import type { SwarmPlanTask, SwarmWorkspaceMode } from "@/lib/swarmClient";

export interface SwarmMessageDraft {
  text: string;
  threadId?: string;
  replyToSeq?: number;
  mentions: string[];
}

export interface SwarmBoardViewProps {
  state: SwarmBoardState;
  /** Handle of the current viewer/sender when composing quick replies (defaults to `"coordinator"`). */
  currentHandle?: string;
  /** Optional swarm plan tasks to surface task count badges on goal threads. */
  tasks?: readonly SwarmPlanTask[];
  /** Whether this board is connected to a live Rust swarm runtime. */
  isLive?: boolean;
  /** Called when the user submits a message from the quick-reply / `@worker` composer. */
  onSendMessage?: (draft: SwarmMessageDraft) => void;
  /** Called when the user marks the board read up to the latest message seq. */
  onMarkRead?: (upToSeq: number) => void;
  /** Called when a user clicks a worker card to inspect or focus that worker's session. */
  onSelectWorker?: (worker: SwarmWorker) => void;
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
    dotClass: "bg-faint",
    cardClass: "opacity-65",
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

function getWorkerWorkspaceMode(worker: SwarmWorker): SwarmWorkspaceMode | null {
  const mode = (worker as SwarmWorker & { workspaceMode?: SwarmWorkspaceMode }).workspaceMode;
  return mode === "inherit" || mode === "share" || mode === "branch" ? mode : null;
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

export function SwarmBoardView({
  state,
  currentHandle = "coordinator",
  tasks,
  isLive = false,
  onSendMessage,
  onMarkRead,
  onSelectWorker,
  className,
}: SwarmBoardViewProps) {
  const reduced = useReducedMotion();
  const [query, setQuery] = useState("");
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(null);
  const [workerFilter, setWorkerFilter] = useState<string | null>(null);
  const [mentionFilter, setMentionFilter] = useState<string | null>(null);
  const [onlyUnread, setOnlyUnread] = useState(false);

  const [draftText, setDraftText] = useState("");
  const [replyTo, setReplyTo] = useState<SwarmMessage | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const normalizedCurrent = normalizeHandle(currentHandle);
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

  const mentionTargets = useMemo(() => {
    const seen = new Set<string>(["all"]);
    const handles = ["all"];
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

  return (
    <section
      aria-label="Swarm board"
      data-testid="swarm-board-view"
      className={cn(
        "flex h-full min-h-0 flex-col overflow-hidden rounded-xl border border-hairline bg-card text-foreground shadow-card",
        className,
      )}
    >
      {/* Header & Live Status Summary */}
      <header className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-hairline bg-raised/70 px-4 py-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="flex size-7 shrink-0 items-center justify-center rounded-lg border border-hairline bg-card text-accent shadow-surface">
            <MessageSquare aria-hidden className="size-3.5" />
          </span>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2 className="truncate text-sm font-semibold tracking-tight text-foreground">
                {state.title}
              </h2>
              {isLive && (
                <span
                  data-testid="swarm-live-badge"
                  className="inline-flex shrink-0 items-center gap-1 rounded-full border border-add/35 bg-add/10 px-1.5 py-0.5 text-3xs font-medium text-add"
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
              {counts.totalWorkers} {counts.totalWorkers === 1 ? "worker" : "workers"} ·{" "}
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

        <div className="flex flex-wrap items-center gap-1.5" data-testid="swarm-status-counts">
          <Chip className="border-accent/30 bg-accent/10 tabular-nums text-accent">
            <span
              aria-hidden
              className={cn(
                "size-1.5 rounded-full bg-accent",
                counts.working > 0 && !reduced && "animate-pulse-soft",
              )}
            />
            {counts.working} working
          </Chip>
          <Chip className="tabular-nums text-muted-foreground">{counts.waiting} waiting</Chip>
          {counts.done > 0 && (
            <Chip className="border-add/30 bg-add/10 tabular-nums text-add">
              {counts.done} done
            </Chip>
          )}
          {counts.blocked > 0 && (
            <Chip className="border-destructive/35 bg-destructive/10 tabular-nums text-destructive">
              {counts.blocked} blocked
            </Chip>
          )}
          <button
            type="button"
            data-testid="swarm-unread-filter"
            aria-pressed={onlyUnread}
            onClick={() => setOnlyUnread((prev) => !prev)}
            className={cn(
              "inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-2xs font-medium tabular-nums transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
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

        <div className="ml-auto flex items-center gap-2">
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
              className="h-7 w-52 rounded-lg border border-hairline bg-background pl-7 pr-2.5 text-xs text-foreground placeholder:text-faint outline-none transition-colors focus:border-ring focus:ring-2 focus:ring-ring/25"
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

      {/* Worker Roster Strip */}
      <div className="border-b border-hairline bg-well/35 px-4 py-3">
        <div className="mb-2 flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <Users aria-hidden className="size-3.5 text-muted-foreground" />
            <span className="text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
              Worker Roster
            </span>
            <span className="rounded bg-well px-1.5 py-0.5 font-mono text-3xs tabular-nums text-faint">
              {visibleWorkers.length}
            </span>
          </div>
          {hasActiveFilters && (
            <button
              type="button"
              data-testid="swarm-clear-filters"
              onClick={clearFilters}
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-2xs text-muted-foreground transition-colors hover:bg-veil-raised hover:text-foreground"
            >
              <X aria-hidden className="size-3" />
              Clear filters
            </button>
          )}
        </div>

        <div
          className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4"
          data-testid="swarm-worker-roster"
        >
          {visibleWorkers.map((worker) => {
            const meta = WORKER_STATE_META[worker.state];
            const StateIcon = meta.icon;
            const handle = normalizeHandle(worker.name);
            const isSelected = workerFilter === handle;
            const workspaceMode = getWorkerWorkspaceMode(worker);
            const showRole =
              worker.role && normalizeHandle(worker.role) !== handle;

            return (
              <div
                key={worker.id}
                data-testid={`swarm-worker-card-${worker.name}`}
                className={cn(
                  "flex flex-col gap-2 rounded-lg border p-2.5 shadow-surface transition-all",
                  isSelected
                    ? "border-accent/60 bg-selected ring-1 ring-accent/20"
                    : cn(
                        "border-hairline bg-card hover:border-hairline-strong",
                        meta.cardClass,
                      ),
                )}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <button
                      type="button"
                      onClick={() => {
                        setWorkerFilter((prev) => (prev === handle ? null : handle));
                        onSelectWorker?.(worker);
                      }}
                      className="block max-w-full truncate text-left text-xs font-semibold text-foreground transition-colors hover:text-accent"
                      title={`Filter feed by @${worker.name}`}
                    >
                      @{worker.name}
                    </button>
                    {showRole && (
                      <p className="truncate text-3xs text-faint">{worker.role}</p>
                    )}
                  </div>
                  <span
                    className={cn(
                      "inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-3xs font-medium",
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
                  className="line-clamp-2 text-2xs leading-relaxed text-muted-foreground"
                  title={worker.ownedSlice}
                >
                  {worker.ownedSlice}
                </p>

                <div className="mt-auto flex flex-wrap items-center gap-1 border-t border-hairline/70 pt-2">
                  <span
                    className="inline-flex items-center gap-1 rounded-md border border-hairline bg-well/80 px-1.5 py-0.5 font-mono text-3xs text-muted-foreground"
                    title={`Model: ${worker.model}`}
                  >
                    <Cpu aria-hidden className="size-2.5 shrink-0" />
                    <span className="max-w-28 truncate">{worker.model}</span>
                  </span>
                  <span
                    className="inline-flex items-center gap-1 rounded-md border border-hairline bg-well/80 px-1.5 py-0.5 font-mono text-3xs text-muted-foreground"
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
                      className="inline-flex items-center gap-1 rounded-md border border-hairline bg-well/80 px-1.5 py-0.5 text-3xs text-muted-foreground"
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
                  <button
                    type="button"
                    onClick={() => insertMention(worker.name)}
                    aria-label={`Mention @${worker.name}`}
                    title={`Insert @${worker.name} in composer`}
                    className="ml-auto inline-flex size-5 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-veil-raised hover:text-accent"
                  >
                    <AtSign aria-hidden className="size-3" />
                  </button>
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

      {/* Main Split: Goal Threads + Chronological Hive Feed */}
      <div className="grid min-h-0 flex-1 grid-cols-1 md:grid-cols-[240px_1fr]">
        {/* Grouped Goal Threads */}
        <aside
          aria-label="Goal threads"
          data-testid="swarm-threads-list"
          className="flex flex-col gap-1.5 overflow-y-auto border-b border-hairline bg-well/25 p-3 scrollbar-thin md:border-b-0 md:border-r"
        >
          <div className="flex items-center justify-between px-1 pb-0.5">
            <span className="text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
              Goal Threads
            </span>
            <span className="font-mono text-3xs tabular-nums text-faint">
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
            <span className="rounded bg-well px-1.5 py-0.5 font-mono text-3xs tabular-nums text-muted-foreground">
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
                    <span className="text-3xs font-semibold uppercase tracking-wide text-faint">
                      {statusMeta.groupTitle}
                    </span>
                    <span className="font-mono text-3xs tabular-nums text-faint">
                      {section.groups.length}
                    </span>
                  </div>
                )}
                {section.groups.map((group) => {
                  const active = selectedThreadId === group.thread.id;
                  const taskStats = tasksByThreadId.get(group.thread.id);
                  const showGoalSubtitle =
                    group.thread.goal && group.thread.goal.trim() !== group.thread.title.trim();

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
                          className={cn("size-1.5 shrink-0 rounded-full", statusMeta.dotClass)}
                        />
                        <span className="truncate text-xs font-medium text-foreground">
                          {group.thread.title}
                        </span>
                        {group.unreadCount > 0 && (
                          <span className="ml-auto shrink-0 rounded-full bg-accent px-1.5 py-0.5 text-3xs font-semibold tabular-nums text-accent-foreground">
                            {group.unreadCount}
                          </span>
                        )}
                      </div>

                      {showGoalSubtitle && (
                        <p className="truncate text-3xs text-muted-foreground">
                          {group.thread.goal}
                        </p>
                      )}

                      <div className="flex flex-wrap items-center gap-1.5 pt-0.5 text-3xs text-faint">
                        <span className="tabular-nums">{group.messages.length} msgs</span>
                        <span aria-hidden>·</span>
                        <span className="tabular-nums">{group.participants.length} agents</span>
                        {taskStats && taskStats.total > 0 && (
                          <span
                            data-testid={`swarm-thread-tasks-${group.thread.id}`}
                            className="ml-auto rounded border border-hairline bg-well px-1 py-0.5 font-mono text-3xs tabular-nums text-muted-foreground"
                          >
                            {taskStats.done}/{taskStats.total} tasks
                          </span>
                        )}
                        {!taskStats && (
                          <span
                            className={cn(
                              "ml-auto rounded border px-1 py-0.5 text-3xs font-medium",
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
        </aside>

        {/* Chronological @mention Feed & Composer */}
        <div className="flex min-h-0 flex-col bg-background">
          {/* Clickable @mention Filter Chips Bar */}
          <div
            data-testid="swarm-mention-filter-bar"
            role="group"
            aria-label="Filter by @mention"
            className="flex flex-wrap items-center gap-1.5 border-b border-hairline bg-well/25 px-4 py-2"
          >
            <span className="inline-flex items-center gap-1 text-3xs font-semibold uppercase tracking-wide text-faint">
              <AtSign aria-hidden className="size-3" />
              Filter
            </span>
            <button
              type="button"
              data-testid="swarm-mention-filter-reset"
              aria-pressed={!mentionFilter && !workerFilter}
              onClick={() => {
                setMentionFilter(null);
                setWorkerFilter(null);
              }}
              className={cn(
                "rounded-full border px-2 py-0.5 text-3xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                !mentionFilter && !workerFilter
                  ? "border-accent/50 bg-accent/15 text-accent"
                  : "border-hairline bg-card text-muted-foreground hover:border-hairline-strong hover:text-foreground",
              )}
            >
              All
            </button>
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
                    "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-3xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                    active
                      ? "border-accent bg-accent text-accent-foreground shadow-surface"
                      : "border-hairline bg-card text-muted-foreground hover:border-accent/40 hover:text-foreground",
                  )}
                >
                  <span>@{handle}</span>
                  {count > 0 && (
                    <span
                      className={cn(
                        "font-mono text-3xs tabular-nums",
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
              <div className="ml-auto flex flex-wrap items-center gap-1.5 text-3xs">
                {workerFilter && (
                  <button
                    type="button"
                    data-testid="active-worker-filter"
                    onClick={() => setWorkerFilter(null)}
                    className="inline-flex items-center gap-1 rounded-md border border-accent/35 bg-accent/10 px-1.5 py-0.5 font-medium text-accent transition-colors hover:bg-accent/20"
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
                    className="inline-flex items-center gap-1 rounded-md border border-mention/40 bg-mention/10 px-1.5 py-0.5 font-medium text-mention transition-colors hover:bg-mention/20"
                  >
                    mention: @{mentionFilter}
                    <X aria-hidden className="size-2.5" />
                  </button>
                )}
              </div>
            )}
          </div>

          <div
            className="flex-1 space-y-2.5 overflow-y-auto px-4 py-3.5 scrollbar-thin"
            data-testid="swarm-message-feed"
            role="log"
            aria-live="polite"
          >
            {visibleMessages.map((msg) => {
              const isUnread = msg.seq > state.lastReadSeq;
              const segments = tokenizeMessageContent(msg.text);
              const threadName = msg.threadId ? threadTitleById.get(msg.threadId) : undefined;
              const targets = getMessageMentions(msg);
              const isSelfAuthor = normalizeHandle(msg.sender) === normalizedCurrent;

              return (
                <article
                  key={msg.seq}
                  data-testid={`swarm-message-${msg.seq}`}
                  data-unread={isUnread ? "true" : "false"}
                  className={cn(
                    "group rounded-lg border px-3 py-2.5 text-xs transition-colors",
                    isUnread
                      ? "border-hairline border-l-2 border-l-accent bg-accent/[0.04] shadow-surface"
                      : "border-hairline bg-card hover:border-hairline-strong",
                  )}
                >
                  <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
                    <span className="font-mono text-3xs tabular-nums text-faint">#{msg.seq}</span>

                    {/* Author badge */}
                    <button
                      type="button"
                      onClick={() => setWorkerFilter(normalizeHandle(msg.sender))}
                      className={cn(
                        "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-2xs font-semibold transition-colors",
                        isSelfAuthor
                          ? "border-accent/30 bg-accent/10 text-accent hover:bg-accent/20"
                          : "border-hairline bg-well text-foreground hover:border-accent/40 hover:text-accent",
                      )}
                    >
                      @{msg.sender}
                    </button>

                    {/* Distinct target mention badges */}
                    {targets.length > 0 && (
                      <span
                        className="inline-flex flex-wrap items-center gap-1 text-3xs text-faint"
                        data-testid={`swarm-message-targets-${msg.seq}`}
                      >
                        <span aria-hidden>→</span>
                        {targets.map((target) => (
                          <span
                            key={target}
                            className="rounded-md border border-mention/25 bg-mention/10 px-1.5 py-0.5 font-medium text-mention"
                          >
                            @{target}
                          </span>
                        ))}
                      </span>
                    )}

                    {msg.isDone && (
                      <span className="inline-flex items-center gap-0.5 rounded-full border border-add/30 bg-add/10 px-1.5 py-0.5 text-3xs font-semibold text-add">
                        <Check aria-hidden className="size-2.5" />
                        DONE
                      </span>
                    )}
                    {isUnread && (
                      <span className="rounded-full bg-accent/15 px-1.5 py-0.5 text-3xs font-semibold text-accent">
                        NEW
                      </span>
                    )}
                    {threadName && !selectedThreadId && (
                      <span className="rounded-md border border-hairline bg-well/70 px-1.5 py-0.5 text-3xs text-muted-foreground">
                        {threadName}
                      </span>
                    )}
                    {typeof msg.replyToSeq === "number" && (
                      <span className="font-mono text-3xs text-faint">re #{msg.replyToSeq}</span>
                    )}
                    <span className="ml-auto font-mono text-3xs tabular-nums text-faint">
                      {formatShortTime(msg.createdAt)}
                    </span>
                    <button
                      type="button"
                      data-testid={`swarm-reply-btn-${msg.seq}`}
                      onClick={() => insertMention(msg.sender, msg)}
                      className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-2xs text-muted-foreground transition-colors hover:bg-veil-raised hover:text-foreground"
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
                              "mx-0.5 inline-flex items-center rounded px-1 py-0.5 font-medium transition-colors",
                              isFiltered
                                ? "bg-accent text-accent-foreground"
                                : "bg-mention/15 text-mention hover:bg-mention/25",
                            )}
                          >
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
              <span className="text-3xs font-semibold uppercase tracking-wide text-faint">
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
                      "rounded-full border px-2 py-0.5 text-3xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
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
                  className="ml-auto inline-flex items-center gap-1.5 rounded-full border border-accent/30 bg-accent/10 px-2 py-0.5 text-3xs font-medium text-accent"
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

            <div className="flex flex-col gap-2 rounded-xl border border-hairline bg-card p-2 shadow-surface transition-colors focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/25">
              <textarea
                ref={inputRef}
                rows={2}
                value={draftText}
                onChange={(event) => setDraftText(event.target.value)}
                onKeyDown={handleComposerKeyDown}
                placeholder={`Post as @${currentHandle} (use @worker to wake an agent)…`}
                aria-label="Swarm board message"
                data-testid="swarm-composer-input"
                className="min-h-12 w-full resize-none bg-transparent px-1 py-0.5 text-xs leading-relaxed text-foreground placeholder:text-faint outline-none"
              />
              <div className="flex items-center justify-between gap-2 border-t border-hairline/70 pt-1.5">
                <span className="text-3xs text-faint">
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
    </section>
  );
}
