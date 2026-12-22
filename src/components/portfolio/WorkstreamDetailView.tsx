import { useMemo, useState } from "react";
import {
  Archive,
  ArrowLeft,
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  Crown,
  GitBranch,
  Plus,
  X,
} from "@/icons";
import { cn } from "@/lib/cn";
import {
  archiveFinishedWorkstreamThreads,
  formatAgentHours,
  formatDurationHours,
  formatRelativeTime,
  openPortfolioThread,
  updateWorkstreamManagers,
  updateWorkstreamState,
  type UnifiedPortfolioSession,
  type WorkstreamMilestoneStatus,
  type WorkstreamRowViewModel,
  type WorkstreamState,
} from "./portfolioData";

export interface WorkstreamDetailViewProps {
  workstream: WorkstreamRowViewModel;
  allSessions: UnifiedPortfolioSession[];
  onBack: () => void;
  onRefresh: () => void;
}

type MilestoneFilter = "all" | WorkstreamMilestoneStatus;

const MILESTONE_FILTERS: { id: MilestoneFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "in_progress", label: "In progress" },
  { id: "done", label: "Done" },
  { id: "blocked", label: "Blocked" },
  { id: "not_started", label: "Not started" },
];

const WORKSTREAM_STATES: { value: WorkstreamState; label: string }[] = [
  { value: "active", label: "Active" },
  { value: "paused", label: "Paused" },
  { value: "queued", label: "Queued" },
  { value: "completed", label: "Completed" },
];

export function WorkstreamDetailView({
  workstream,
  allSessions,
  onBack,
  onRefresh,
}: WorkstreamDetailViewProps) {
  const [milestoneFilter, setMilestoneFilter] = useState<MilestoneFilter>("all");
  const [threadsExpanded, setThreadsExpanded] = useState(false);
  const [assigningManager, setAssigningManager] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const milestoneCounts = useMemo(() => {
    const counts: Record<MilestoneFilter, number> = {
      all: workstream.milestones.length,
      in_progress: 0,
      done: 0,
      blocked: 0,
      not_started: 0,
    };
    for (const m of workstream.milestones) {
      counts[m.status] += 1;
    }
    return counts;
  }, [workstream.milestones]);

  const visibleMilestones = useMemo(() => {
    if (milestoneFilter === "all") return workstream.milestones;
    return workstream.milestones.filter((m) => m.status === milestoneFilter);
  }, [workstream.milestones, milestoneFilter]);

  const managerIdSet = useMemo(
    () => new Set(workstream.managers.map((m) => m.sessionId)),
    [workstream.managers],
  );

  const candidateManagers = useMemo(() => {
    const inSection = workstream.threads.filter((t) => t.hostKind === "local" && !t.archived && !managerIdSet.has(t.id));
    if (inSection.length > 0) return inSection;
    return allSessions.filter((s) => s.hostKind === "local" && !s.archived && !managerIdSet.has(s.id)).slice(0, 20);
  }, [workstream.threads, allSessions, managerIdSet]);

  const openThreads = useMemo(
    () => workstream.threads.filter((t) => !t.archived),
    [workstream.threads],
  );

  const archivableFinishedIds = useMemo(
    () =>
      openThreads
        .filter((t) => t.hostKind === "local" && !managerIdSet.has(t.id) && t.status === "done" && !t.needsAttention)
        .map((t) => t.id),
    [openThreads, managerIdSet],
  );

  const handleAssignManager = async (sessionId: string) => {
    if (!sessionId) return;
    setBusyAction("manager");
    try {
      await updateWorkstreamManagers(workstream.id, [...workstream.managers.map((m) => m.sessionId), sessionId]);
      setAssigningManager(false);
      onRefresh();
    } finally {
      setBusyAction(null);
    }
  };

  const handleRemoveManager = async (sessionId: string) => {
    setBusyAction("manager");
    try {
      await updateWorkstreamManagers(
        workstream.id,
        workstream.managers.map((m) => m.sessionId).filter((id) => id !== sessionId),
      );
      onRefresh();
    } finally {
      setBusyAction(null);
    }
  };

  const handleStateChange = async (nextState: WorkstreamState) => {
    setBusyAction("state");
    try {
      await updateWorkstreamState(workstream.id, nextState);
      onRefresh();
    } finally {
      setBusyAction(null);
    }
  };

  const handleArchiveFinished = async () => {
    if (archivableFinishedIds.length === 0) return;
    setArchiving(true);
    try {
      await archiveFinishedWorkstreamThreads(archivableFinishedIds);
      onRefresh();
    } finally {
      setArchiving(false);
    }
  };

  const primaryManager = workstream.managers[0] ?? null;

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="portfolio-workstream-detail">
      {/* Header */}
      <header className="flex h-[52px] shrink-0 items-center gap-2 border-b border-hairline px-6">
        <button
          type="button"
          onClick={onBack}
          aria-label="Back to Workstreams"
          className="grid size-7 shrink-0 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground"
        >
          <ArrowLeft className="size-4" />
        </button>

        <h1 className="m-0 truncate text-base font-semibold tracking-tight text-foreground">{workstream.name}</h1>

        <span className="rounded-full border border-border bg-veil-raised px-2 py-0.5 font-mono text-3xs font-semibold text-foreground">
          P{workstream.rank}
        </span>

        {workstream.runningCount > 0 ? (
          <span className="inline-flex items-center gap-1.5 rounded-full border border-pill-success-border bg-pill-success-bg px-2.5 py-0.5 text-2xs text-pill-success-fg">
            <span className="size-1.5 rounded-full bg-add" aria-hidden />
            <span>{workstream.runningCount} running</span>
          </span>
        ) : (
          <span className="rounded-full border border-border bg-veil-raised px-2.5 py-0.5 text-2xs text-muted-foreground">
            {workstream.effectiveState}
          </span>
        )}

        {workstream.needsAttentionCount > 0 && (
          <span
            data-testid="detail-attention-pill"
            className="inline-flex items-center gap-1.5 rounded-full border border-pill-waiting-border bg-pill-waiting-bg px-2.5 py-0.5 text-2xs font-medium text-pill-waiting-fg"
          >
            <span className="size-1.5 rounded-full bg-warning" aria-hidden />
            <span>{workstream.needsAttentionCount} needs you</span>
          </span>
        )}

        {workstream.totalMilestones > 0 && (
          <span className="rounded-full border border-border bg-veil-raised px-2.5 py-0.5 font-mono text-2xs text-secondary-foreground">
            {workstream.doneMilestones}/{workstream.totalMilestones}
            {workstream.estHoursLeft != null ? ` · ${formatDurationHours(workstream.estHoursLeft)} left` : ""}
          </span>
        )}

        <span className="hidden rounded-full border border-border bg-veil-raised px-2.5 py-0.5 font-mono text-2xs text-muted-foreground xl:inline-block">
          {formatAgentHours(workstream.agentHoursTotal)} wk · {workstream.agentHoursToday.toFixed(1)} today
        </span>

        <div className="ml-auto flex shrink-0 items-center gap-2.5">
          {workstream.reportUpdatedAt && (
            <span className="text-2xs text-faint">Updated {formatRelativeTime(workstream.reportUpdatedAt)}</span>
          )}
          <button
            type="button"
            onClick={() => {
              if (primaryManager) openPortfolioThread(primaryManager.sessionId);
              else setAssigningManager(true);
            }}
            title={primaryManager ? `Jump to ${primaryManager.title}` : "Assign a manager thread"}
            aria-label={primaryManager ? "Jump to manager" : "Assign manager"}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-primary px-2.5 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-95"
          >
            <span>Jump to manager</span>
            <ArrowUpRight className="size-3.5" />
          </button>
        </div>
      </header>

      {/* Main Content */}
      <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-7 py-5">
        {/* Goal + Manager Threads */}
        <div className="grid grid-cols-1 gap-6 border-b border-hairline pb-4 lg:grid-cols-[1.6fr_1fr]">
          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <span className="text-3xs font-semibold uppercase tracking-wider text-faint">Goal</span>
              <label className="inline-flex items-center gap-1.5 text-2xs text-faint">
                <span>State</span>
                <select
                  aria-label="Workstream state"
                  disabled={busyAction === "state"}
                  value={workstream.configuredState}
                  onChange={(e) => void handleStateChange(e.target.value as WorkstreamState)}
                  className="rounded border border-border bg-card px-1.5 py-0.5 text-2xs text-secondary-foreground outline-none"
                >
                  {WORKSTREAM_STATES.map((st) => (
                    <option key={st.value} value={st.value}>
                      {st.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <p className="m-0 text-sm leading-relaxed text-foreground">
              {workstream.goal || "No structured goal published for this workstream yet."}
            </p>
            <div className="mt-1.5 text-2xs text-faint">
              Priority basis: {workstream.priorityBasis || "standing order"}
              {workstream.quotaShareTarget != null
                ? ` · quota target ${Math.round(workstream.quotaShareTarget * (workstream.quotaShareTarget <= 1 ? 100 : 1))}% of weekly pool`
                : ""}
            </div>
          </div>

          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <span className="text-3xs font-semibold uppercase tracking-wider text-faint">Manager threads</span>
              <button
                type="button"
                onClick={() => setAssigningManager((v) => !v)}
                className="inline-flex items-center gap-0.5 text-2xs text-info hover:underline"
              >
                <Plus className="size-3" />
                <span>Assign</span>
              </button>
            </div>

            {assigningManager && (
              <div className="mb-2 rounded-lg border border-border bg-card p-2">
                {candidateManagers.length === 0 ? (
                  <div className="text-2xs text-faint">No unassigned open sessions available.</div>
                ) : (
                  <div className="flex items-center gap-2">
                    <select
                      aria-label="Choose manager thread"
                      defaultValue=""
                      onChange={(e) => void handleAssignManager(e.target.value)}
                      className="h-7 flex-1 rounded border border-border bg-well px-2 text-xs text-foreground outline-none"
                    >
                      <option value="" disabled>
                        Select a session…
                      </option>
                      {candidateManagers.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.title} ({s.hostLabel})
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      onClick={() => setAssigningManager(false)}
                      aria-label="Cancel manager assignment"
                      className="rounded p-1 text-faint hover:text-foreground"
                    >
                      <X className="size-3.5" />
                    </button>
                  </div>
                )}
              </div>
            )}

            <div className="flex flex-col gap-1.5">
              {workstream.managers.length === 0 ? (
                <div className="rounded-lg border border-hairline bg-card/60 px-3 py-2 text-xs text-faint">
                  No manager thread assigned yet.
                </div>
              ) : (
                workstream.managers.map((mgr) => (
                  <div
                    key={mgr.sessionId}
                    className="flex items-center gap-2 rounded-lg border border-border bg-card px-3 py-2 text-xs text-foreground"
                  >
                    <Crown className="size-3.5 shrink-0 text-warning" aria-hidden />
                    <button
                      type="button"
                      onClick={() => openPortfolioThread(mgr.sessionId)}
                      className="min-w-0 flex-1 truncate text-left font-medium hover:underline"
                    >
                      {mgr.title}
                    </button>
                    <span className="inline-flex shrink-0 items-center gap-1 text-2xs text-add">
                      <span
                        className={cn("size-1.5 rounded-full", mgr.running ? "bg-add" : "bg-faint")}
                        aria-hidden
                      />
                      <span>{mgr.hostLabel}</span>
                    </span>
                    <button
                      type="button"
                      onClick={() => openPortfolioThread(mgr.sessionId)}
                      aria-label={`Open ${mgr.title}`}
                      className="rounded p-0.5 text-faint hover:text-foreground"
                    >
                      <ArrowUpRight className="size-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleRemoveManager(mgr.sessionId)}
                      aria-label={`Remove ${mgr.title} as manager`}
                      className="rounded p-0.5 text-faint hover:text-destructive"
                    >
                      <X className="size-3" />
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>

        {/* Finish Line & Estimate + Milestones */}
        <section aria-labelledby="finish-line-heading">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <h2
              id="finish-line-heading"
              className="m-0 text-3xs font-semibold uppercase tracking-wider text-faint"
            >
              Finish line and estimate
            </h2>
            <div role="group" aria-label="Filter milestones" className="flex flex-wrap items-center gap-1 text-2xs">
              {MILESTONE_FILTERS.map((f) => (
                <button
                  key={f.id}
                  type="button"
                  aria-pressed={milestoneFilter === f.id}
                  onClick={() => setMilestoneFilter(f.id)}
                  className={cn(
                    "rounded-full px-2.5 py-0.5 transition-colors",
                    milestoneFilter === f.id
                      ? "bg-selected font-medium text-foreground"
                      : "text-muted-foreground hover:bg-surface-hover hover:text-foreground",
                  )}
                >
                  {f.label} {milestoneCounts[f.id]}
                </button>
              ))}
            </div>
          </div>

          <p className="m-0 text-xs leading-relaxed text-secondary-foreground">
            <strong className="text-foreground">Finish line:</strong>{" "}
            {workstream.finishLine || "No finish line published yet."}
          </p>
          <p className="mb-3 mt-1.5 text-xs text-muted-foreground">
            <strong className="text-foreground">
              {workstream.doneMilestones} of {workstream.totalMilestones} milestones done
              {workstream.estHoursLeft != null ? ` · about ${formatDurationHours(workstream.estHoursLeft)} to finish` : ""}
            </strong>
            {workstream.unsizedMilestones > 0 ? ` (+${workstream.unsizedMilestones} unsized)` : ""}.
            {workstream.reportUpdatedAt && (
              <>
                {" "}
                Updated {formatRelativeTime(workstream.reportUpdatedAt)}
                {workstream.reportUpdatedByLabel ? ` by ${workstream.reportUpdatedByLabel}` : ""}.
              </>
            )}
          </p>

          {/* Milestones Table */}
          {visibleMilestones.length === 0 ? (
            <div className="rounded-xl border border-hairline bg-card/60 px-4 py-6 text-center text-xs text-muted-foreground">
              {workstream.milestones.length === 0
                ? "No milestones published for this workstream yet."
                : "No milestones match the selected status filter."}
            </div>
          ) : (
            <div>
              <div className="grid grid-cols-[minmax(0,2fr)_104px_82px_minmax(0,1.5fr)_84px] gap-3 border-b border-hairline pb-2 text-2xs font-medium text-faint">
                <div>Milestone</div>
                <div>Status</div>
                <div>Est. left</div>
                <div>Basis</div>
                <div className="text-right">Updated</div>
              </div>
              <div className="divide-y divide-hairline text-xs">
                {visibleMilestones.map((ms) => (
                  <div
                    key={ms.id}
                    data-testid={`milestone-row-${ms.id}`}
                    className="grid grid-cols-[minmax(0,2fr)_104px_82px_minmax(0,1.5fr)_84px] items-center gap-3 py-2.5"
                  >
                    <div className={cn(ms.status === "done" ? "text-secondary-foreground" : "font-medium text-foreground")}>
                      {ms.title}
                    </div>
                    <div>
                      {ms.status === "in_progress" ? (
                        <span className="inline-flex items-center gap-1 rounded-full bg-pill-waiting-bg px-2 py-0.5 text-2xs text-pill-waiting-fg">
                          <span className="size-1.5 rounded-full bg-warning" aria-hidden />
                          <span>in progress</span>
                        </span>
                      ) : ms.status === "done" ? (
                        <span className="text-xs text-add">done</span>
                      ) : ms.status === "blocked" ? (
                        <span className="inline-flex items-center gap-1 rounded-full bg-pill-error-bg px-2 py-0.5 text-2xs text-pill-error-fg">
                          <span className="size-1.5 rounded-full bg-destructive" aria-hidden />
                          <span>blocked</span>
                        </span>
                      ) : (
                        <span className="text-xs text-faint">not started</span>
                      )}
                    </div>
                    <div className="font-mono text-xs text-secondary-foreground">
                      {ms.status === "done" ? "–" : formatDurationHours(ms.estHoursLeft)}
                    </div>
                    <div className="truncate text-muted-foreground" title={ms.basis ?? undefined}>
                      {ms.basis || "–"}
                    </div>
                    <div className="text-right font-mono text-2xs text-faint">
                      {formatRelativeTime(ms.updatedAt)}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </section>

        {/* Bottom Collapsible Threads Strip */}
        <section className="mt-auto rounded-xl border border-border bg-card" data-testid="workstream-threads-strip">
          <div className="flex flex-wrap items-center gap-3 px-4 py-3">
            <GitBranch className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <div className="min-w-0 flex-1 text-xs">
              <strong className="text-foreground">
                {workstream.openCount} open {workstream.openCount === 1 ? "thread" : "threads"} in this workstream
              </strong>
              <span className="ml-2 text-muted-foreground">
                {workstream.runningCount} running
                {workstream.hostBreakdown ? ` (${workstream.hostBreakdown})` : ""} · {workstream.idleCount} idle ·{" "}
                {workstream.archivedCount} archived
              </span>
            </div>
            <div className="ml-auto flex items-center gap-2">
              <button
                type="button"
                disabled={archivableFinishedIds.length === 0 || archiving}
                onClick={() => void handleArchiveFinished()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-border px-2.5 py-1 text-xs text-secondary-foreground transition-colors hover:bg-surface-hover hover:text-foreground disabled:opacity-40"
              >
                <Archive className="size-3.5" />
                <span>
                  {archiving ? "Archiving…" : `Archive finished${archivableFinishedIds.length > 0 ? ` (${archivableFinishedIds.length})` : ""}`}
                </span>
              </button>
              <button
                type="button"
                aria-expanded={threadsExpanded}
                onClick={() => setThreadsExpanded((v) => !v)}
                className="inline-flex items-center gap-1 rounded-lg bg-veil-strong px-2.5 py-1 text-xs font-medium text-foreground hover:bg-surface-hover"
              >
                {threadsExpanded ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
                <span>{threadsExpanded ? "Hide threads" : "Inspect threads"}</span>
              </button>
            </div>
          </div>

          {threadsExpanded && (
            <div className="border-t border-hairline px-4 py-2">
              {openThreads.length === 0 ? (
                <div className="py-3 text-center text-xs text-faint">No open threads assigned to this workstream.</div>
              ) : (
                <ul className="m-0 flex list-none flex-col divide-y divide-hairline p-0">
                  {openThreads.map((thread) => (
                    <li key={thread.id} className="flex items-center gap-2.5 py-2 text-xs">
                      <span
                        className={cn(
                          "size-2 shrink-0 rounded-full",
                          thread.needsAttention
                            ? "bg-warning"
                            : thread.status === "running"
                              ? "bg-add"
                              : thread.status === "done"
                                ? "bg-info"
                                : "bg-faint",
                        )}
                        aria-hidden
                      />
                      {managerIdSet.has(thread.id) && (
                        <Crown className="size-3.5 shrink-0 text-warning" aria-label="Manager thread" />
                      )}
                      <button
                        type="button"
                        onClick={() => openPortfolioThread(thread.id)}
                        className="min-w-0 flex-1 truncate text-left font-medium text-foreground hover:underline"
                      >
                        {thread.title}
                      </button>
                      {thread.needsAttention && (
                        <span className="rounded-full border border-pill-waiting-border bg-pill-waiting-bg px-2 py-0.5 text-3xs font-medium text-pill-waiting-fg">
                          Needs you
                        </span>
                      )}
                      <span className="rounded-full border border-border bg-veil-raised px-2 py-0.5 text-3xs text-muted-foreground">
                        {thread.hostLabel}
                      </span>
                      <span className="font-mono text-2xs text-faint">{formatRelativeTime(thread.modified)}</span>
                      <button
                        type="button"
                        onClick={() => openPortfolioThread(thread.id)}
                        aria-label={`Open ${thread.title}`}
                        className="rounded p-1 text-faint hover:bg-surface-hover hover:text-foreground"
                      >
                        <ArrowUpRight className="size-3.5" />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
