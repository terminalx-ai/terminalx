import { useCallback, useEffect, useMemo, useState } from "react";
import { EllipsisVertical } from "@/icons";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/controls";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/menu";
import { Notice, Page, PageHeader } from "@/components/ui/page";
import { useMinute } from "@/lib/statusTime";
import { errorMessage } from "@/lib/api";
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
  useMinute();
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

  const tight = (quota.snapshot?.windows ?? []).filter((window) => window.status === "exhausted" || window.status === "over" || (window.xBudget ?? 0) > 1);
  const running = allWorkstreamRows.filter((row) => row.effectiveState === "running").length;
  const waiting = allWorkstreamRows.reduce((sum, row) => sum + row.needsAttentionCount, 0);
  const lastUpdated = quota.snapshot?.generatedAt ?? reports.updatedAt;

  if (activeTab === "detail" && selectedWorkstream) {
    return (
      <div className="contents" data-testid="portfolio-view">
        <WorkstreamDetailView workstream={selectedWorkstream} allSessions={unifiedSessions} onBack={() => switchTab("workstreams")} onRefresh={handleRefreshAll} />
      </div>
    );
  }
  const tab = activeTab === "detail" ? "workstreams" : activeTab;
  const standing = allWorkstreamRows.length === 0 ? "Bodies of work that several sessions share, in the order that matters to you." : [
    `${running === 0 ? "Nothing is" : running === 1 ? "1 workstream is" : `${running} workstreams are`} running`,
    waiting > 0 && `${waiting} ${waiting === 1 ? "session waits" : "sessions wait"} for you`,
  ].filter(Boolean).join(", ") + ".";

  return (
    <div className="contents" data-testid="portfolio-view">
      <Page>
        <PageHeader
          title="Portfolio"
          lead={standing}
          actions={<>
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger asChild><Button variant="ghost" size="icon" aria-label="More for the portfolio"><EllipsisVertical /></Button></DropdownMenuTrigger>
              <DropdownMenuContent align="end"><DropdownMenuItem onSelect={handleRefreshAll}>Refresh{lastUpdated ? ` (read ${formatRelativeTime(lastUpdated)})` : ""}</DropdownMenuItem></DropdownMenuContent>
            </DropdownMenu>
            <Button
              variant={tab === "workstreams" && allWorkstreamRows.length > 0 ? "accent" : "secondary"}
              data-testid="portfolio-ask-manager"
              busy={askingManager}
              title={hasLivePortfolioManager ? undefined : "Starts a session that knows your workstreams and keeps them in order"}
              onClick={() => void handleAskManager()}
            >
              {hasLivePortfolioManager ? "Open the manager" : "Start a manager"}
            </Button>
          </>}
        >
          <Segmented<"workstreams" | "quota" | "changelog">
            aria-label="Portfolio views"
            className="self-start"
            value={tab}
            onChange={switchTab}
            options={[
              { value: "workstreams", label: "Workstreams" },
              { value: "quota", "aria-label": "Limits", label: <span className="inline-flex items-center gap-1.5">Limits{tight.length > 0 && <span data-testid="rail-quota-alert-dot" role="img" aria-label="Runs out early" className="size-1.5 rounded-full bg-destructive" />}</span> },
              { value: "changelog", label: "History" },
            ]}
          />
        </PageHeader>

        {managerError && <div data-testid="portfolio-manager-error"><Notice tone="failed" title="Couldn’t reach the manager" onDismiss={() => setManagerError(null)}>{managerError}</Notice></div>}

        {tab === "quota" ? (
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
        ) : tab === "changelog" ? (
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
        ) : (
          <PortfolioOverview
            rows={filteredWorkstreamRows}
            hostOptions={hostOptions}
            hostFilter={hostFilter}
            onHostFilterChange={setHostFilter}
            quotaSnapshot={quota.snapshot}
            onSelectWorkstream={selectWorkstream}
            onOpenQuotaPace={() => switchTab("quota")}
            onRefresh={handleRefreshAll}
          />
        )}
      </Page>
    </div>
  );
}

export default PortfolioView;
