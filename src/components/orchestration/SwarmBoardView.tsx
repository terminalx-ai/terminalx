/**
 * Interactive Swarm Board & Hive `@mention` Visualization (PRO-616).
 *
 * Displays:
 * - Live worker roster cards (model, state badge, owned slice, Phase 1 fleet machine target)
 * - Grouped goal threads with unread & status indicators
 * - Chronological `@mention` hive board feed with search/worker/mention filters
 * - Quick-reply & `@worker` mention composer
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
  Hourglass,
  Laptop,
  LoaderCircle,
  MessageSquare,
  Search,
  Send,
  Server,
  Square,
  X,
} from "@/icons";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/chip";
import { cn } from "@/lib/cn";
import {
  extractMentions,
  filterSwarmMessages,
  filterSwarmWorkers,
  formatMachineTargetLabel,
  formatMentionReplyPrefix,
  getSwarmStatusCounts,
  groupMessagesByThread,
  normalizeHandle,
  tokenizeMessageContent,
  type SwarmBoardState,
  type SwarmMachineKind,
  type SwarmMessage,
  type SwarmThreadStatus,
  type SwarmWorker,
  type SwarmWorkerState,
} from "@/lib/swarmBoard";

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
  { label: string; icon: typeof CircleCheck; badgeClass: string; spin?: boolean }
> = {
  working: {
    label: "Working",
    icon: LoaderCircle,
    badgeClass: "border-accent/30 bg-accent/10 text-accent",
    spin: true,
  },
  waiting: {
    label: "Waiting",
    icon: Hourglass,
    badgeClass: "border-hairline bg-well text-muted-foreground",
  },
  blocked: {
    label: "Blocked",
    icon: CircleAlert,
    badgeClass: "border-destructive/30 bg-destructive/10 text-destructive",
  },
  done: {
    label: "Done",
    icon: CircleCheck,
    badgeClass: "border-add/30 bg-add/10 text-add",
  },
  stopped: {
    label: "Stopped",
    icon: Square,
    badgeClass: "border-hairline bg-well text-faint",
  },
  killed: {
    label: "Killed",
    icon: CircleDashed,
    badgeClass: "border-hairline bg-well text-faint line-through",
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

export function SwarmBoardView({
  state,
  currentHandle = "coordinator",
  onSendMessage,
  onMarkRead,
  onSelectWorker,
  className,
}: SwarmBoardViewProps) {
  const [query, setQuery] = useState("");
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(null);
  const [workerFilter, setWorkerFilter] = useState<string | null>(null);
  const [mentionFilter, setMentionFilter] = useState<string | null>(null);
  const [onlyUnread, setOnlyUnread] = useState(false);

  const [draftText, setDraftText] = useState("");
  const [replyTo, setReplyTo] = useState<SwarmMessage | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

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
            onClick={() => setOnlyUnread((prev) => !prev)}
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
              className="h-7 w-52 rounded-md border border-hairline bg-background pl-7 pr-2 text-xs text-foreground placeholder:text-faint outline-none focus:border-ring focus:ring-2 focus:ring-ring/30"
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
      <div className="border-b border-hairline bg-well/40 px-3.5 py-2.5">
        <div className="mb-1.5 flex items-center justify-between gap-2">
          <span className="text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
            Worker Roster
          </span>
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
        </div>

        <div
          className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4"
          data-testid="swarm-worker-roster"
        >
          {visibleWorkers.map((worker) => {
            const meta = WORKER_STATE_META[worker.state];
            const StateIcon = meta.icon;
            const isSelected = workerFilter === normalizeHandle(worker.name);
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
                      const handle = normalizeHandle(worker.name);
                      setWorkerFilter((prev) => (prev === handle ? null : handle));
                      onSelectWorker?.(worker);
                    }}
                    className="truncate text-left text-xs font-semibold text-foreground hover:text-accent"
                    title={`Filter feed by @${worker.name}`}
                  >
                    @{worker.name}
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

                <div className="mt-auto flex flex-wrap items-center gap-1 pt-0.5">
                  <span className="inline-flex items-center gap-1 rounded border border-hairline bg-well px-1.5 py-0.5 text-3xs text-muted-foreground">
                    <Cpu aria-hidden className="size-2.5" />
                    <span className="max-w-28 truncate">{worker.model}</span>
                  </span>
                  <span
                    className="inline-flex items-center gap-1 rounded border border-hairline bg-well px-1.5 py-0.5 text-3xs text-muted-foreground"
                    data-machine-kind={worker.machineTarget.kind}
                  >
                    <MachineIcon kind={worker.machineTarget.kind} className="size-2.5" />
                    <span className="max-w-24 truncate">
                      {formatMachineTargetLabel(worker.machineTarget)}
                    </span>
                  </span>
                  <button
                    type="button"
                    onClick={() => insertMention(worker.name)}
                    aria-label={`Mention @${worker.name}`}
                    title={`Insert @${worker.name} in composer`}
                    className="ml-auto inline-flex items-center rounded p-0.5 text-muted-foreground hover:bg-veil-raised hover:text-accent"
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
      <div className="grid min-h-0 flex-1 grid-cols-1 md:grid-cols-[220px_1fr]">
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
                  setSelectedThreadId((prev) => (prev === group.thread.id ? null : group.thread.id))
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
                    className={cn("size-1.5 shrink-0 rounded-full", THREAD_STATUS_DOT[group.thread.status])}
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

        {/* Chronological @mention Feed & Composer */}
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
                placeholder={`Post as @${currentHandle} (use @worker to wake an agent)…`}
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
    </section>
  );
}
