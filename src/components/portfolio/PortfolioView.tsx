import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ArrowUpRight,
  CheckCircle2,
  CircleDashed,
  Disc,
  Gauge,
  History,
  Layers,
  LayoutList,
  RefreshCw,
  X,
} from "@/icons";
import { errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import { refreshLocalSections, useLocalSections } from "@/lib/localSections";
import { getSessionStore, setSelectedPortfolioWorkstreamId, useSessionStore } from "@/lib/sessions";
import {
  collectHostFilterOptions,
  createPortfolioManagerSession,
  formatRelativeTime,
  openPortfolioThread,
  refreshPortfolioReports,
  runPortfolioManagerAction,
  selectWorkstreamRows,
  sendPromptToPortfolioManager,
  usePortfolioChangelog,
  usePortfolioQuotaPace,
  usePortfolioReports,
  useUnifiedPortfolioSessions,
  type ChangelogKind,
  type QuotaPaceRange,
} from "./portfolioData";
import { PortfolioChangelog } from "./PortfolioChangelog";
import { PortfolioOverview } from "./PortfolioOverview";
import { QuotaPaceView } from "./QuotaPaceView";
import { WorkstreamDetailView } from "./WorkstreamDetailView";

type PortfolioTab = "workstreams" | "quota" | "changelog" | "detail";

export function PortfolioView() {
  const store = useSessionStore();
  const { sections } = useLocalSections();
  const reports = usePortfolioReports();
  const [quotaRange, setQuotaRange] = useState<QuotaPaceRange>("6h");
  const quota = usePortfolioQuotaPace(quotaRange);

  const [activeTab, setActiveTab] = useState<PortfolioTab>(() =>
    store.selectedPortfolioWorkstreamId ? "detail" : "workstreams",
  );
  const [selectedWorkstreamId, setSelectedWorkstreamId] = useState<string | null>(
    () => store.selectedPortfolioWorkstreamId ?? null,
  );
  const [hostFilter, setHostFilter] = useState<string>("all");
  const [changelogKind, setChangelogKind] = useState<ChangelogKind | null>(null);
  const [changelogWorkstreamId, setChangelogWorkstreamId] = useState<string | null>(null);
  const [askingManager, setAskingManager] = useState(false);
  const [managerError, setManagerError] = useState<string | null>(null);

  const changelog = usePortfolioChangelog({
    sectionId: changelogWorkstreamId,
    kind: changelogKind,
  });

  // Respond when an external caller (e.g. sidebar right-click "Open in Portfolio") targets a specific workstream.
  useEffect(() => {
    if (store.selectedPortfolioWorkstreamId) {
      setSelectedWorkstreamId(store.selectedPortfolioWorkstreamId);
      setActiveTab("detail");
    }
  }, [store.selectedPortfolioWorkstreamId, store.navigationVersion]);

  const unifiedSessions = useUnifiedPortfolioSessions();
  const hostOptions = useMemo(() => collectHostFilterOptions(unifiedSessions), [unifiedSessions]);

  const allWorkstreamRows = useMemo(
    () =>
      selectWorkstreamRows({
        sections,
        reportsState: reports.state,
        sessions: unifiedSessions,
        hostFilter: "all",
      }),
    [sections, reports.state, unifiedSessions],
  );

  const filteredWorkstreamRows = useMemo(
    () =>
      hostFilter === "all"
        ? allWorkstreamRows
        : selectWorkstreamRows({
            sections,
            reportsState: reports.state,
            sessions: unifiedSessions,
            hostFilter,
          }),
    [hostFilter, allWorkstreamRows, sections, reports.state, unifiedSessions],
  );

  const selectedWorkstream = useMemo(
    () => allWorkstreamRows.find((w) => w.id === selectedWorkstreamId) ?? null,
    [allWorkstreamRows, selectedWorkstreamId],
  );

  const activeCount = useMemo(
    () => allWorkstreamRows.filter((w) => w.effectiveState === "running" || w.configuredState === "active").length,
    [allWorkstreamRows],
  );

  const portfolioManagerId = reports.state.portfolioManagerSessionId ?? null;
  const hasLivePortfolioManager = useMemo(
    () => Boolean(portfolioManagerId && unifiedSessions.some((s) => s.id === portfolioManagerId && !s.archived)),
    [portfolioManagerId, unifiedSessions],
  );

  const selectWorkstream = useCallback((sectionId: string) => {
    setSelectedWorkstreamId(sectionId);
    setSelectedPortfolioWorkstreamId(sectionId);
    setActiveTab("detail");
  }, []);

  const switchTab = useCallback((tab: "workstreams" | "quota" | "changelog") => {
    setActiveTab(tab);
    setSelectedWorkstreamId(null);
    setSelectedPortfolioWorkstreamId(null);
  }, []);

  const handleRefreshAll = useCallback(() => {
    void refreshLocalSections().catch(() => {});
    void reports.refresh();
    void quota.refresh();
    void changelog.refresh();
  }, [reports, quota, changelog]);

  const handleAskManager = useCallback(
    async (prompt?: string) => {
      setManagerError(null);
      setAskingManager(true);
      try {
        await runPortfolioManagerAction(async () => {
          // Resolve the authoritative Portfolio Manager from the backend inside the
          // serialized manager queue so overlapping requests never spawn duplicate managers.
          const latest = await refreshPortfolioReports({ throwOnError: true });
          const liveManagerId = latest.portfolioManagerSessionId ?? null;
          const liveLocalSessions =
            typeof getSessionStore === "function" ? getSessionStore().sessions : store.sessions;
          // Use the live session store (never stale render-captured unifiedSessions)
          // so an archived manager cannot be reactivated by a pacing prompt.
          const liveManagerSession = liveManagerId
            ? liveLocalSessions.find((s) => s.id === liveManagerId)
            : undefined;
          const managerIsLive = Boolean(liveManagerSession && !liveManagerSession.archived);
          const trimmed = prompt?.trim();
          if (managerIsLive && liveManagerId) {
            if (!trimmed) {
              openPortfolioThread(liveManagerId);
            } else {
              await sendPromptToPortfolioManager(liveManagerId, trimmed, liveLocalSessions);
            }
            return;
          }
          await createPortfolioManagerSession(trimmed);
        });
      } catch (cause) {
        setManagerError(errorMessage(cause));
      } finally {
        setAskingManager(false);
      }
    },
    [unifiedSessions, store.sessions],
  );

  const overBudget = (quota.snapshot?.overBudgetCount ?? 0) > 0;
  const lastUpdated = quota.snapshot?.generatedAt ?? reports.updatedAt;

  return (
    <div className="flex h-full min-h-0 flex-1 overflow-hidden bg-shell text-foreground" data-testid="portfolio-view">
      {/* Internal Portfolio Left Sub-Rail */}
      <nav
        aria-label="Portfolio navigation"
        className="flex w-[210px] shrink-0 flex-col border-r border-hairline bg-frame"
      >
        <div className="flex h-[52px] shrink-0 items-center gap-2 border-b border-hairline px-3.5">
          <Layers className="size-4 text-foreground" aria-hidden />
          <span className="text-sm font-semibold text-foreground">Portfolio</span>
          <span className="ml-auto rounded bg-veil-raised px-1.5 py-0.5 font-mono text-3xs text-muted-foreground">
            {activeCount} active
          </span>
        </div>

        <div className="flex min-h-0 flex-1 flex-col overflow-hidden p-2.5">
          <div className="px-2 pb-1 text-3xs font-semibold uppercase tracking-wider text-faint">Views</div>
          <div className="mb-4 flex flex-col gap-0.5">
            <button
              type="button"
              aria-current={activeTab === "workstreams" ? "page" : undefined}
              onClick={() => switchTab("workstreams")}
              className={cn(
                "flex h-8 items-center gap-2 rounded-lg px-2.5 text-xs transition-colors",
                activeTab === "workstreams"
                  ? "bg-selected font-medium text-foreground"
                  : "text-secondary-foreground hover:bg-surface-hover hover:text-foreground",
              )}
            >
              <LayoutList className="size-3.5 text-muted-foreground" />
              <span>Workstreams</span>
            </button>

            <button
              type="button"
              aria-current={activeTab === "quota" ? "page" : undefined}
              onClick={() => switchTab("quota")}
              className={cn(
                "flex h-8 items-center gap-2 rounded-lg px-2.5 text-xs transition-colors",
                activeTab === "quota"
                  ? "bg-selected font-medium text-foreground"
                  : "text-secondary-foreground hover:bg-surface-hover hover:text-foreground",
              )}
            >
              <Gauge className="size-3.5 text-muted-foreground" />
              <span>Quota &amp; pace</span>
              {overBudget && (
                <span
                  aria-label="Over budget"
                  data-testid="rail-quota-alert-dot"
                  className="ml-auto size-2 rounded-full bg-destructive"
                />
              )}
            </button>

            <button
              type="button"
              aria-current={activeTab === "changelog" ? "page" : undefined}
              onClick={() => switchTab("changelog")}
              className={cn(
                "flex h-8 items-center gap-2 rounded-lg px-2.5 text-xs transition-colors",
                activeTab === "changelog"
                  ? "bg-selected font-medium text-foreground"
                  : "text-secondary-foreground hover:bg-surface-hover hover:text-foreground",
              )}
            >
              <History className="size-3.5 text-muted-foreground" />
              <span>Changelog</span>
              {changelog.entries.length > 0 && (
                <span className="ml-auto font-mono text-2xs text-faint">{changelog.entries.length}</span>
              )}
            </button>
          </div>

          <div className="px-2 pb-1 text-3xs font-semibold uppercase tracking-wider text-faint">Workstreams</div>
          <div className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto scrollbar-thin">
            {allWorkstreamRows.length === 0 ? (
              <div className="px-2.5 py-2 text-2xs text-faint">No workstreams</div>
            ) : (
              allWorkstreamRows.map((ws) => {
                const selected = activeTab === "detail" && selectedWorkstreamId === ws.id;
                const running = ws.effectiveState === "running";
                const completed = ws.effectiveState === "completed";
                return (
                  <button
                    key={ws.id}
                    type="button"
                    aria-current={selected ? "page" : undefined}
                    onClick={() => selectWorkstream(ws.id)}
                    className={cn(
                      "flex h-7 shrink-0 items-center gap-2 rounded-md px-2.5 text-xs transition-colors",
                      selected
                        ? "bg-selected font-medium text-foreground"
                        : running
                          ? "text-foreground hover:bg-surface-hover"
                          : "text-muted-foreground hover:bg-surface-hover hover:text-foreground",
                    )}
                  >
                    {running ? (
                      <Disc className="size-3.5 shrink-0 text-add" aria-hidden />
                    ) : completed ? (
                      <CheckCircle2 className="size-3.5 shrink-0 text-info" aria-hidden />
                    ) : (
                      <CircleDashed className="size-3.5 shrink-0 text-faint" aria-hidden />
                    )}
                    <span className="min-w-0 flex-1 truncate text-left">{ws.name}</span>
                    <span className="ml-auto font-mono text-2xs text-faint">{ws.rank}</span>
                  </button>
                );
              })
            )}
          </div>

          {/* Pinned Bottom Ask Manager + Refresh */}
          <div className="mt-2 shrink-0 border-t border-hairline pt-3">
            <button
              type="button"
              disabled={askingManager}
              onClick={() => void handleAskManager()}
              data-testid="portfolio-ask-manager"
              className="flex h-8 w-full items-center gap-2 rounded-lg border border-border bg-veil-raised px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-surface-hover disabled:opacity-50"
            >
              <ArrowUpRight className="size-3.5 shrink-0 text-primary" />
              <span className="truncate">
                {askingManager
                  ? "Starting manager…"
                  : hasLivePortfolioManager
                    ? "Ask the manager"
                    : "Ask the manager"}
              </span>
            </button>
            {!hasLivePortfolioManager && (
              <div className="mt-1 px-1 text-3xs text-faint">Creates a briefed Portfolio Manager thread</div>
            )}
            {managerError && (
              <div
                role="alert"
                data-testid="portfolio-manager-error"
                className="mt-2 flex items-start gap-1.5 rounded-md border border-destructive/30 bg-destructive/10 px-2 py-1.5 text-2xs text-destructive"
              >
                <span className="min-w-0 flex-1 break-words">{managerError}</span>
                <button
                  type="button"
                  aria-label="Dismiss manager error"
                  onClick={() => setManagerError(null)}
                  className="shrink-0 rounded-sm p-0.5 text-destructive/80 hover:text-destructive"
                >
                  <X className="size-3" />
                </button>
              </div>
            )}
            <div className="mt-2 flex items-center justify-between px-1 text-2xs text-faint">
              <span>Updated {lastUpdated ? formatRelativeTime(lastUpdated) : "just now"}</span>
              <button
                type="button"
                onClick={handleRefreshAll}
                className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground"
              >
                <RefreshCw className="size-3" />
                <span>Refresh</span>
              </button>
            </div>
          </div>
        </div>
      </nav>

      {/* Main Content Canvas */}
      <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-shell">
        {activeTab === "quota" ? (
          <QuotaPaceView
            range={quotaRange}
            onRangeChange={setQuotaRange}
            snapshot={quota.snapshot}
            loading={quota.loading}
            error={quota.error}
            onRefresh={() => void quota.refresh()}
            onSelectWorkstream={selectWorkstream}
            onAskManagerToPace={(prompt) => void handleAskManager(prompt)}
          />
        ) : activeTab === "changelog" ? (
          <PortfolioChangelog
            entries={changelog.entries}
            loading={changelog.loading}
            error={changelog.error}
            workstreams={allWorkstreamRows}
            kindFilter={changelogKind}
            onKindFilterChange={setChangelogKind}
            workstreamFilter={changelogWorkstreamId}
            onWorkstreamFilterChange={setChangelogWorkstreamId}
            onSelectWorkstream={selectWorkstream}
            onRefresh={handleRefreshAll}
          />
        ) : activeTab === "detail" && selectedWorkstream ? (
          <WorkstreamDetailView
            workstream={selectedWorkstream}
            allSessions={unifiedSessions}
            onBack={() => switchTab("workstreams")}
            onRefresh={handleRefreshAll}
          />
        ) : (
          <PortfolioOverview
            rows={filteredWorkstreamRows}
            hostOptions={hostOptions}
            hostFilter={hostFilter}
            onHostFilterChange={setHostFilter}
            quotaSnapshot={quota.snapshot}
            updatedAt={lastUpdated}
            onSelectWorkstream={selectWorkstream}
            onOpenQuotaPace={() => switchTab("quota")}
            onAskManager={() => void handleAskManager()}
            onRefresh={handleRefreshAll}
          />
        )}
      </main>
    </div>
  );
}

export default PortfolioView;
