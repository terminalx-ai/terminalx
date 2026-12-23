import { useMemo, useState } from "react";
import {
  AlertCircle,
  ArrowDown,
  ArrowRight,
  ArrowUp,
  ArrowUpRight,
  CheckCircle2,
  ChevronDown,
  Layers,
  Monitor,
  Pause,
  Plus,
  Sparkles,
} from "@/icons";
import { cn } from "@/lib/cn";
import {
  createWorkstreamSection,
  formatAgentHours,
  formatDurationHours,
  formatRelativeTime,
  openPortfolioThread,
  reorderWorkstreamSection,
  type HostFilterOption,
  type QuotaPaceSnapshot,
  type WorkstreamRowViewModel,
} from "./portfolioData";

export interface PortfolioOverviewProps {
  rows: WorkstreamRowViewModel[];
  hostOptions: HostFilterOption[];
  hostFilter: string;
  onHostFilterChange: (hostId: string) => void;
  quotaSnapshot: QuotaPaceSnapshot | null;
  updatedAt: string | null;
  onSelectWorkstream: (sectionId: string) => void;
  onOpenQuotaPace: () => void;
  onAskManager: () => void;
  onRefresh: () => void;
}

function ShippedSparkline({ days, active }: { days: number[]; active: boolean }) {
  const max = Math.max(1, ...days);
  const barWidth = 8;
  const gap = 3;
  return (
    <svg width="78" height="22" viewBox="0 0 78 22" className="block" aria-hidden="true">
      {days.map((count, idx) => {
        const x = idx * (barWidth + gap);
        const h = count > 0 ? Math.max(4, Math.round((count / max) * 18)) : 3;
        const y = 22 - h;
        const fill = count === 0 ? "var(--surface-muted)" : active ? "var(--accent-add)" : "var(--ink-faint)";
        return <rect key={idx} x={x} y={y} width={idx === 6 ? 9 : barWidth} height={h} rx={1.5} fill={fill} />;
      })}
    </svg>
  );
}

export function PortfolioOverview({
  rows,
  hostOptions,
  hostFilter,
  onHostFilterChange,
  quotaSnapshot,
  updatedAt,
  onSelectWorkstream,
  onOpenQuotaPace,
  onAskManager,
  onRefresh,
}: PortfolioOverviewProps) {
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const latestPriorityTs = useMemo(() => {
    let best: string | null = null;
    for (const row of rows) {
      if (row.priorityUpdatedAt && (!best || row.priorityUpdatedAt > best)) {
        best = row.priorityUpdatedAt;
      }
    }
    return best;
  }, [rows]);

  const peakWindow = useMemo(() => {
    if (!quotaSnapshot || quotaSnapshot.windows.length === 0) return null;
    const rank = (status: string) => {
      if (status === "exhausted") return 4;
      if (status === "over") return 3;
      if (status === "ok") return 2;
      if (status === "headroom") return 1;
      return 0;
    };
    let worst = quotaSnapshot.windows[0];
    for (const w of quotaSnapshot.windows) {
      const rW = rank(w.status);
      const rWorst = rank(worst.status);
      if (rW > rWorst || (rW === rWorst && (w.xBudget ?? -1) > (worst.xBudget ?? -1))) {
        worst = w;
      }
    }
    return worst;
  }, [quotaSnapshot]);

  const handleReorder = async (sectionId: string, by: -1 | 1) => {
    setBusyId(sectionId);
    setActionError(null);
    try {
      await reorderWorkstreamSection(sectionId, by);
      onRefresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not reorder workstream");
    } finally {
      setBusyId(null);
    }
  };

  const handleCreate = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = newName.trim();
    if (!trimmed) return;
    setBusyId("create");
    setActionError(null);
    try {
      await createWorkstreamSection(trimmed);
      setNewName("");
      setCreating(false);
      onRefresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not create workstream");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="portfolio-overview">
      {/* Top Header */}
      <header className="flex min-h-[52px] shrink-0 flex-wrap items-center gap-x-2.5 gap-y-2 border-b border-hairline px-6 py-2">
        <h1 className="m-0 text-base font-semibold tracking-tight text-foreground">Workstreams</h1>
        {latestPriorityTs && (
          <span className="rounded-full border border-border bg-veil-raised px-2.5 py-0.5 text-2xs text-muted-foreground">
            Priorities set {formatRelativeTime(latestPriorityTs)}
          </span>
        )}
        {peakWindow && (() => {
          const isHot =
            peakWindow.status === "exhausted" ||
            peakWindow.status === "over" ||
            (peakWindow.xBudget != null && peakWindow.xBudget > 1.0);
          const isNeutral = !isHot && peakWindow.status === "unknown";
          const paceText =
            peakWindow.status === "exhausted"
              ? "exhausted"
              : peakWindow.status === "over" && peakWindow.xBudget == null
                ? "over reserve"
                : peakWindow.xBudget != null
                  ? `${peakWindow.xBudget.toFixed(1)}×`
                  : peakWindow.status === "unknown"
                    ? "idle"
                    : "on pace";
          return (
            <button
              type="button"
              onClick={onOpenQuotaPace}
              data-testid="overview-quota-pill"
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-2xs transition-colors",
                isHot
                  ? "border-pill-error-border bg-pill-error-bg text-pill-error-fg hover:bg-destructive/20"
                  : isNeutral
                    ? "border-border bg-veil-raised text-muted-foreground hover:bg-surface-hover"
                    : "border-pill-success-border bg-pill-success-bg text-pill-success-fg hover:bg-add/20",
              )}
            >
              <span>
                Quota &amp; pace · {peakWindow.providerLabel || peakWindow.agent} {paceText}
              </span>
              <ArrowRight className="size-3" />
            </button>
          );
        })()}

        <div aria-hidden className="min-w-0 flex-1" />
        <div className="flex flex-wrap items-center gap-2.5">
          <label className="relative inline-flex items-center gap-1.5 rounded-full border border-border bg-veil-raised py-1 pl-2.5 pr-2 text-xs text-secondary-foreground">
            <Monitor className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <select
              aria-label="Filter by host"
              data-testid="portfolio-host-filter"
              value={hostFilter}
              onChange={(e) => onHostFilterChange(e.target.value)}
              className="appearance-none bg-transparent pr-4 text-xs leading-tight text-secondary-foreground outline-none"
            >
              {hostOptions.map((opt) => (
                <option key={opt.id} value={opt.id} className="bg-card text-foreground">
                  {opt.label}
                </option>
              ))}
            </select>
            <ChevronDown
              className="pointer-events-none absolute right-2 top-1/2 size-3 -translate-y-1/2 text-muted-foreground"
              aria-hidden
            />
          </label>
          <span className="shrink-0 whitespace-nowrap text-2xs text-faint">
            Updated {updatedAt ? formatRelativeTime(updatedAt) : "just now"}
          </span>
        </div>
      </header>

      {actionError && (
        <div
          role="alert"
          className="mx-6 mt-3 flex items-center gap-2 rounded-lg border border-pill-error-border bg-pill-error-bg px-3 py-2 text-xs text-pill-error-fg"
        >
          <AlertCircle className="size-3.5 shrink-0" />
          <span>{actionError}</span>
        </div>
      )}

      {/* Table Body */}
      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4">
        <div className="mb-2.5 flex items-center justify-between gap-2">
          <span className="min-w-0 text-3xs font-semibold uppercase tracking-wider text-faint">
            Active &amp; Queued Workstreams
          </span>
          <button
            type="button"
            onClick={() => setCreating((v) => !v)}
            className="inline-flex shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-md border border-border bg-veil-raised px-2 py-1 text-2xs font-medium text-secondary-foreground transition-colors hover:bg-surface-hover hover:text-foreground"
          >
            <Plus className="size-3 shrink-0" />
            <span>New workstream</span>
          </button>
        </div>

        {creating && (
          <form
            onSubmit={handleCreate}
            className="mb-3 flex items-center gap-2 rounded-xl border border-border bg-card p-3"
          >
            <input
              type="text"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="Workstream name (e.g. Schema v3, Release readiness)…"
              aria-label="New workstream name"
              className="h-8 flex-1 rounded-md border border-border bg-well px-2.5 text-xs text-foreground outline-none focus:border-primary"
              autoFocus
            />
            <button
              type="submit"
              disabled={!newName.trim() || busyId === "create"}
              className="h-8 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground disabled:opacity-50"
            >
              Create
            </button>
            <button
              type="button"
              onClick={() => {
                setCreating(false);
                setNewName("");
              }}
              className="h-8 rounded-md border border-border px-2.5 text-xs text-muted-foreground hover:text-foreground"
            >
              Cancel
            </button>
          </form>
        )}

        {rows.length === 0 ? (
          <div
            data-testid="portfolio-empty-state"
            className="mt-6 flex flex-col items-center justify-center rounded-xl border border-border bg-card px-8 py-12 text-center"
          >
            <span className="mb-3 grid size-10 place-items-center rounded-xl border border-border bg-raised text-primary">
              <Layers className="size-5" />
            </span>
            <h2 className="m-0 text-sm font-semibold text-foreground">No workstreams yet</h2>
            <p className="mt-1.5 max-w-md text-xs text-muted-foreground">
              Group parallel agent threads into priority-ranked workstreams, track milestone progress, and keep weekly
              provider quotas on pace across local, paired, and cloud hosts.
            </p>
            <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
              <button
                type="button"
                onClick={() => setCreating(true)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3.5 py-1.5 text-xs font-medium text-primary-foreground"
              >
                <Plus className="size-3.5" />
                <span>Create workstream</span>
              </button>
              <button
                type="button"
                onClick={onAskManager}
                className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-raised px-3.5 py-1.5 text-xs font-medium text-foreground hover:bg-surface-hover"
              >
                <Sparkles className="size-3.5 text-primary" />
                <span>Ask the Portfolio Manager</span>
              </button>
            </div>
          </div>
        ) : (
          <div role="table" aria-label="Ranked workstreams">
            {/* Column Header */}
            <div
              role="row"
              className="grid grid-cols-[64px_124px_minmax(0,2.4fr)_156px_102px_86px_142px] gap-3 border-b border-hairline pb-2.5 text-2xs font-medium text-faint"
            >
              <div role="columnheader" className="pr-1 text-right">
                Priority
              </div>
              <div role="columnheader">State</div>
              <div role="columnheader">Workstream and goal</div>
              <div role="columnheader">Progress</div>
              <div role="columnheader">Shipped / d (7d)</div>
              <div role="columnheader" className="text-right">
                Agent time
              </div>
              <div role="columnheader">Providers · models</div>
            </div>

            {/* Rows */}
            <div role="rowgroup" className="divide-y divide-hairline">
              {rows.map((row, idx) => {
                const progressPct =
                  row.totalMilestones > 0 ? Math.round((row.doneMilestones / row.totalMilestones) * 100) : 0;
                const isRunning = row.effectiveState === "running";
                const isPaused = row.effectiveState === "paused";
                const isCompleted = row.effectiveState === "completed";
                return (
                  <div
                    key={row.id}
                    role="row"
                    data-testid={`workstream-row-${row.id}`}
                    className="group grid grid-cols-[64px_124px_minmax(0,2.4fr)_156px_102px_86px_142px] items-start gap-3 py-3.5 transition-colors hover:bg-surface-hover/50"
                  >
                    {/* Standing priority + delta + reorder */}
                    <div role="cell" className="flex flex-col items-end gap-1 pr-1">
                      <div className="flex items-center justify-end gap-0.5 font-mono text-sm font-semibold text-foreground">
                        <span className={cn(!isRunning && "text-muted-foreground")}>{row.rank}</span>
                        {row.priorityDelta === "up" && (
                          <ArrowUp className="size-3 text-add" aria-label="Promoted in priority" />
                        )}
                        {row.priorityDelta === "down" && (
                          <ArrowDown className="size-3 text-warning" aria-label="Demoted in priority" />
                        )}
                      </div>
                      <div className="flex items-center gap-0.5 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
                        <button
                          type="button"
                          disabled={idx === 0 || busyId === row.id}
                          onClick={() => void handleReorder(row.id, -1)}
                          aria-label={`Move ${row.name} up`}
                          className="rounded p-0.5 text-faint hover:bg-surface-hover hover:text-foreground disabled:opacity-30"
                        >
                          <ArrowUp className="size-3" />
                        </button>
                        <button
                          type="button"
                          disabled={idx === rows.length - 1 || busyId === row.id}
                          onClick={() => void handleReorder(row.id, 1)}
                          aria-label={`Move ${row.name} down`}
                          className="rounded p-0.5 text-faint hover:bg-surface-hover hover:text-foreground disabled:opacity-30"
                        >
                          <ArrowDown className="size-3" />
                        </button>
                      </div>
                    </div>

                    {/* State + running/open + needsPerson attention badge */}
                    <div role="cell" className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        {isRunning ? (
                          <span className="size-2 shrink-0 rounded-full bg-add" aria-hidden />
                        ) : isCompleted ? (
                          <CheckCircle2 className="size-3 shrink-0 text-info" aria-hidden />
                        ) : (
                          <Pause className="size-3 shrink-0 text-faint" aria-hidden />
                        )}
                        <span
                          className={cn(
                            "text-xs font-medium",
                            isRunning ? "text-foreground" : "text-muted-foreground",
                          )}
                        >
                          {isRunning
                            ? "Running"
                            : isPaused
                              ? "Paused"
                              : isCompleted
                                ? "Done"
                                : row.effectiveState === "queued"
                                  ? "Queued"
                                  : "Idle"}
                        </span>
                      </div>
                      <div className="mt-0.5 text-2xs text-muted-foreground">
                        {isRunning
                          ? `${row.runningCount} running · ${row.openCount} open`
                          : `${row.openCount} open${row.archivedCount > 0 ? ` · ${row.archivedCount} done` : ""}`}
                      </div>
                      {row.needsAttentionCount > 0 && (
                        <div
                          data-testid={`workstream-attention-${row.id}`}
                          className="mt-1 inline-flex items-center gap-1 rounded-full border border-pill-waiting-border bg-pill-waiting-bg px-1.5 py-0.5 text-3xs font-medium text-pill-waiting-fg"
                        >
                          <span className="size-1.5 rounded-full bg-warning" aria-hidden />
                          <span>{row.needsAttentionCount} needs you</span>
                        </div>
                      )}
                    </div>

                    {/* Workstream & Goal + Managers */}
                    <div role="cell" className="min-w-0 pr-2">
                      <button
                        type="button"
                        onClick={() => onSelectWorkstream(row.id)}
                        className="block max-w-full truncate text-left text-sm font-semibold text-foreground hover:underline"
                      >
                        {row.name}
                      </button>
                      <p className="m-0 mt-0.5 line-clamp-2 text-xs text-muted-foreground">
                        {row.goal || "No structured goal published yet."}
                      </p>
                      {row.managers.length > 0 && (
                        <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-2xs text-faint">
                          <span>Managers:</span>
                          {row.managers.map((mgr, mIdx) => (
                            <span key={mgr.sessionId} className="inline-flex items-center gap-1">
                              {mIdx > 0 && <span aria-hidden>·</span>}
                              <button
                                type="button"
                                onClick={() => openPortfolioThread(mgr.sessionId)}
                                className="inline-flex items-center gap-0.5 text-info hover:underline"
                              >
                                <span>{mgr.title}</span>
                                <ArrowUpRight className="size-3" />
                              </button>
                            </span>
                          ))}
                        </div>
                      )}
                    </div>

                    {/* Progress */}
                    <div role="cell" className="min-w-0 text-xs">
                      {row.totalMilestones > 0 ? (
                        <>
                          <div className="font-medium text-foreground">
                            {row.doneMilestones}/{row.totalMilestones} done
                            {row.estHoursLeft != null ? ` · ${formatDurationHours(row.estHoursLeft)} left` : ""}
                          </div>
                          <div className="mt-1.5 h-1.5 w-28 overflow-hidden rounded-full bg-muted">
                            <div
                              className="h-full rounded-full bg-add transition-all"
                              style={{ width: `${progressPct}%` }}
                            />
                          </div>
                          {row.unsizedMilestones > 0 && (
                            <div className="mt-1 text-2xs text-faint">(+{row.unsizedMilestones} unsized)</div>
                          )}
                        </>
                      ) : (
                        <div className="text-muted-foreground">
                          {row.cadenceNote || "No milestones published"}
                        </div>
                      )}
                    </div>

                    {/* 7-day Shipped / d sparkline */}
                    <div role="cell">
                      <ShippedSparkline days={row.shippedByDay} active={isRunning} />
                      <div className="mt-1 text-2xs text-faint">{row.shippedThisWeek} this week</div>
                    </div>

                    {/* Agent time */}
                    <div role="cell" className="text-right">
                      <div className="font-mono text-xs font-medium text-foreground">
                        {formatAgentHours(row.agentHoursTotal)}
                      </div>
                      <div className="font-mono text-2xs text-faint">
                        {row.agentHoursToday.toFixed(1)} h today
                      </div>
                    </div>

                    {/* Providers · models */}
                    <div role="cell" className="min-w-0">
                      {row.providerMix.length > 0 ? (
                        <>
                          <div className="mb-1.5 flex h-2 w-24 gap-px overflow-hidden rounded-sm">
                            {row.providerMix.map((seg) => (
                              <span
                                key={`${seg.provider}:${seg.model}`}
                                title={`${seg.label} (${seg.pct}%)`}
                                style={{ width: `${Math.max(8, seg.pct)}%`, backgroundColor: seg.color }}
                              />
                            ))}
                          </div>
                          <div className="truncate text-2xs text-muted-foreground">
                            {row.providerMix.map((s) => s.label).join(", ")}
                          </div>
                        </>
                      ) : (
                        <span className="text-2xs text-faint">—</span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
