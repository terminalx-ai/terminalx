import { useMemo, useState } from "react";
import {
  AlertCircle,
  ArrowUpCircle,
  ArrowUpRight,
  CheckCircle2,
  FileText,
  Gauge,
  History,
  PanelsTopLeft,
  RotateCcw,
  Sparkles,
} from "@/icons";
import { cn } from "@/lib/cn";
import {
  formatDayHeading,
  formatRelativeTime,
  openPortfolioThread,
  revertSidebarEdit,
  type ChangelogEntry,
  type ChangelogKind,
  type WorkstreamRowViewModel,
} from "./portfolioData";

export interface PortfolioChangelogProps {
  entries: ChangelogEntry[];
  loading: boolean;
  error: string | null;
  workstreams: WorkstreamRowViewModel[];
  kindFilter: ChangelogKind | null;
  onKindFilterChange: (kind: ChangelogKind | null) => void;
  workstreamFilter: string | null;
  onWorkstreamFilterChange: (sectionId: string | null) => void;
  onSelectWorkstream: (sectionId: string) => void;
  onRefresh: () => void;
}

const KIND_FILTERS: { id: ChangelogKind | null; label: string }[] = [
  { id: null, label: "All" },
  { id: "quota_rebalance", label: "Quota rebalances" },
  { id: "priority_change", label: "Priorities" },
  { id: "milestone_done", label: "Milestones" },
  { id: "sidebar_edit", label: "Sidebar edits" },
];

function kindBadgeVisual(kind: ChangelogKind): {
  icon: React.ReactNode;
  iconBg: string;
  pillClass: string;
} {
  switch (kind) {
    case "quota_rebalance":
      return {
        icon: <Gauge className="size-4" />,
        iconBg: "bg-primary/15 text-info",
        pillClass: "border-primary/35 text-info",
      };
    case "sidebar_edit":
      return {
        icon: <PanelsTopLeft className="size-4" />,
        iconBg: "bg-merged/15 text-merged",
        pillClass: "border-merged/35 text-merged",
      };
    case "milestone_done":
      return {
        icon: <CheckCircle2 className="size-4" />,
        iconBg: "bg-add/15 text-add",
        pillClass: "border-pill-success-border text-pill-success-fg",
      };
    case "priority_change":
      return {
        icon: <ArrowUpCircle className="size-4" />,
        iconBg: "bg-warning/15 text-warning",
        pillClass: "border-pill-waiting-border text-pill-waiting-fg",
      };
    case "report_updated":
      return {
        icon: <FileText className="size-4" />,
        iconBg: "bg-info/15 text-info",
        pillClass: "border-pill-working-border text-pill-working-fg",
      };
    case "decision":
    default:
      return {
        icon: <Sparkles className="size-4" />,
        iconBg: "bg-primary/15 text-primary",
        pillClass: "border-border text-secondary-foreground",
      };
  }
}

export function PortfolioChangelog({
  entries,
  loading,
  error,
  workstreams,
  kindFilter,
  onKindFilterChange,
  workstreamFilter,
  onWorkstreamFilterChange,
  onSelectWorkstream,
  onRefresh,
}: PortfolioChangelogProps) {
  const [revertingId, setRevertingId] = useState<string | null>(null);
  const [revertedIds, setRevertedIds] = useState<Set<string>>(() => new Set());
  const [revertError, setRevertError] = useState<string | null>(null);

  const workstreamNameById = useMemo(
    () => new Map(workstreams.map((ws) => [ws.id, ws.name])),
    [workstreams],
  );

  const grouped = useMemo(() => {
    const groups: { heading: string; items: ChangelogEntry[] }[] = [];
    const byHeading = new Map<string, ChangelogEntry[]>();
    for (const entry of entries) {
      const heading = formatDayHeading(entry.ts);
      const list = byHeading.get(heading);
      if (list) list.push(entry);
      else {
        const created = [entry];
        byHeading.set(heading, created);
        groups.push({ heading, items: created });
      }
    }
    return groups;
  }, [entries]);

  const handleRevert = async (editId: string) => {
    setRevertingId(editId);
    setRevertError(null);
    try {
      await revertSidebarEdit(editId);
      setRevertedIds((prev) => new Set(prev).add(editId));
      onRefresh();
    } catch (cause) {
      setRevertError(cause instanceof Error ? cause.message : "Could not revert sidebar edit");
    } finally {
      setRevertingId(null);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="portfolio-changelog">
      {/* Header */}
      <header className="flex h-[52px] shrink-0 items-center gap-2.5 border-b border-hairline px-6">
        <h1 className="m-0 text-base font-semibold tracking-tight text-foreground">Changelog</h1>

        <div role="group" aria-label="Filter changelog kind" className="ml-2 flex flex-wrap items-center gap-1 text-2xs">
          {KIND_FILTERS.map((chip) => {
            const active = kindFilter === chip.id;
            return (
              <button
                key={chip.id ?? "all"}
                type="button"
                aria-pressed={active}
                onClick={() => onKindFilterChange(chip.id)}
                className={cn(
                  "rounded-full px-2.5 py-0.5 transition-colors",
                  active
                    ? "bg-selected font-medium text-foreground"
                    : "border border-border bg-veil-raised text-muted-foreground hover:text-foreground",
                )}
              >
                {chip.id === null ? `All (${entries.length})` : chip.label}
              </button>
            );
          })}
        </div>

        <label className="ml-auto inline-flex items-center gap-1.5 rounded-full border border-border bg-veil-raised px-2.5 py-1 text-xs text-secondary-foreground">
          <select
            aria-label="Filter by workstream"
            data-testid="changelog-workstream-filter"
            value={workstreamFilter ?? ""}
            onChange={(e) => onWorkstreamFilterChange(e.target.value || null)}
            className="bg-transparent text-xs text-secondary-foreground outline-none"
          >
            <option value="" className="bg-card text-foreground">
              All workstreams
            </option>
            {workstreams.map((ws) => (
              <option key={ws.id} value={ws.id} className="bg-card text-foreground">
                {ws.name}
              </option>
            ))}
          </select>
        </label>
      </header>

      {revertError && (
        <div
          role="alert"
          className="mx-7 mt-3 flex items-center gap-2 rounded-lg border border-pill-error-border bg-pill-error-bg px-3 py-2 text-xs text-pill-error-fg"
        >
          <AlertCircle className="size-3.5 shrink-0" />
          <span>{revertError}</span>
        </div>
      )}

      {/* Timeline Body */}
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-7 py-5">
        {error && entries.length === 0 ? (
          <div
            role="alert"
            className="flex flex-col items-center justify-center rounded-xl border border-pill-error-border bg-pill-error-bg px-6 py-10 text-center"
          >
            <AlertCircle className="mb-2 size-5 text-pill-error-fg" />
            <p className="m-0 text-sm font-medium text-foreground">Could not load changelog</p>
            <p className="mt-1 text-xs text-muted-foreground">{error}</p>
            <button
              type="button"
              onClick={onRefresh}
              className="mt-3 rounded-lg border border-border bg-card px-3 py-1.5 text-xs font-medium text-foreground hover:bg-surface-hover"
            >
              Retry
            </button>
          </div>
        ) : loading && entries.length === 0 ? (
          <div className="rounded-xl border border-border bg-card p-6 text-xs text-muted-foreground">
            Loading changelog entries…
          </div>
        ) : grouped.length === 0 ? (
          <div
            data-testid="changelog-empty"
            className="flex flex-col items-center justify-center rounded-xl border border-border bg-card px-8 py-12 text-center"
          >
            <History className="mb-2 size-6 text-muted-foreground" />
            <h2 className="m-0 text-sm font-semibold text-foreground">No changelog events yet</h2>
            <p className="mt-1 max-w-md text-xs text-muted-foreground">
              Priority shifts, quota rebalances, completed milestones, and agent sidebar edits are recorded here in
              chronological order.
            </p>
          </div>
        ) : (
          grouped.map((group) => (
            <section key={group.heading} className="flex flex-col gap-3">
              <div className="text-3xs font-semibold uppercase tracking-wider text-faint">{group.heading}</div>
              {group.items.map((entry) => {
                const visual = kindBadgeVisual(entry.kind);
                const workstreamName = entry.sectionId ? workstreamNameById.get(entry.sectionId) : null;
                const isReverted = Boolean(entry.revertEditId && revertedIds.has(entry.revertEditId));
                return (
                  <article
                    key={entry.id}
                    data-testid={`changelog-entry-${entry.id}`}
                    className="flex items-start gap-3.5 rounded-xl border border-border bg-card p-4"
                  >
                    <span className={cn("grid size-8 shrink-0 place-items-center rounded-lg", visual.iconBg)}>
                      {visual.icon}
                    </span>

                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-semibold text-foreground">{entry.summary}</span>
                        <span
                          className={cn(
                            "rounded-full border bg-veil-raised px-2 py-0.5 font-mono text-3xs",
                            visual.pillClass,
                          )}
                        >
                          {entry.kind}
                        </span>
                        <span className="ml-auto font-mono text-2xs text-faint">
                          {formatRelativeTime(entry.ts)}
                        </span>
                      </div>

                      {entry.detail && (
                        <p className="m-0 mt-1 text-xs leading-relaxed text-secondary-foreground">{entry.detail}</p>
                      )}

                      <div className="mt-2.5 flex flex-wrap items-center gap-3 text-2xs text-faint">
                        {entry.actorSessionId ? (
                          <button
                            type="button"
                            onClick={() => openPortfolioThread(entry.actorSessionId!)}
                            className="inline-flex items-center gap-1 text-info hover:underline"
                          >
                            <span>{entry.actorLabel || "Manager thread"}</span>
                            <ArrowUpRight className="size-3" />
                          </button>
                        ) : entry.actorLabel ? (
                          <span className="text-muted-foreground">{entry.actorLabel}</span>
                        ) : null}

                        {entry.sectionId && (
                          <>
                            <span aria-hidden>·</span>
                            <button
                              type="button"
                              onClick={() => onSelectWorkstream(entry.sectionId!)}
                              className="text-muted-foreground hover:text-foreground hover:underline"
                            >
                              View {workstreamName || "workstream"} →
                            </button>
                          </>
                        )}

                        {entry.kind === "sidebar_edit" && entry.revertEditId && (
                          <>
                            <span aria-hidden>·</span>
                            <button
                              type="button"
                              disabled={revertingId === entry.revertEditId || isReverted}
                              onClick={() => void handleRevert(entry.revertEditId!)}
                              data-testid={`revert-sidebar-edit-${entry.id}`}
                              className="inline-flex items-center gap-1 rounded-md border border-border bg-veil-raised px-2 py-0.5 font-medium text-foreground transition-colors hover:bg-surface-hover disabled:opacity-50"
                            >
                              <RotateCcw className="size-3" />
                              <span>
                                {isReverted
                                  ? "Reverted"
                                  : revertingId === entry.revertEditId
                                    ? "Reverting…"
                                    : "Revert sidebar edit"}
                              </span>
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                  </article>
                );
              })}
            </section>
          ))
        )}
      </div>
    </div>
  );
}
