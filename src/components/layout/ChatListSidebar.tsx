import { useMemo, useRef, useState } from "react";
import { BotsSidebarSection } from "@/components/bots/BotsSidebarSection";
import { botFoldsHolding, placeBotSessions, useBotSidebarGroups } from "@/components/bots/botSidebarGroups";
import { LocalSidebarSections, sectionRows } from "./LocalSidebarSections";
import { groupLocalSessions, useLocalSections } from "@/lib/localSections";
import { SquarePen } from "@/icons";
import { AnnouncementCard } from "./AnnouncementCard";
import { SidebarTitlebar, ViewMenu, passesSidebarViewFilters } from "./SidebarTitlebar";
import { errorMessage } from "@/lib/api";
import { useExperimentalSettings } from "@/lib/experimentalSettings";
import { usePrefs } from "@/lib/prefs";
import { conversationTitle, setShowArchived, startChat, useSessionStore } from "@/lib/sessions";
import { legacyReviewerSessions, sessionPipelines, useIssuePipelines } from "@/lib/issuePipeline";
import type { SessionEntry } from "@/types/session";
import { isLocalKey } from "@/types/target";
import { AppDestinations, SidebarVisibilityContext, useResolvedSidebarVisibility, type RailProps } from "./ProjectRail";
import { ArchivedFooterEntry, ArchivedSidebarView, ConversationRow, FilteredEmpty, ListHeading, PinnedGroup, QUICK_JUMP_IDLE, QuickJumpContext, RemovedWorkspaces, SidebarFooter, archivedConversations, asideRows, conversationLink, handleSidebarListKeyDown, isHiddenWorkerSession, locationOf, orderConversations, useAutoPin, useMetaHeld, useRevealSelected, useSidebarQuickJump, useSidebarScrollRestore, useStableSlots } from "./SessionSidebar";
import { SidebarBulkBar } from "./SidebarBulkBar";
import { setSidebarFilter, useSidebarFilter } from "@/lib/sidebarFilter";
import { MachinesSection } from "@/components/machines/MachinesSection";
import { CloudOrganizations } from "./CloudOrganizations";
import { useSidebarOrder, customSessionOrder } from "@/lib/sidebarOrder";
import { SortableActivityList, SortableStatusGroups, SidebarDragScope, SidebarSortList, SidebarOrderError } from "./SidebarSort";
import { splitBotSessions } from "@/lib/botChats";
import { useBotStore } from "@/lib/bots";
import { groupSessionsByStatus } from "@/lib/sidebarView";
import { useSessionRowFacts } from "@/lib/sessionRowStatus";
import { useSetAside } from "@/lib/useSetAside";
import { SetAsideList } from "./SetAsideList";
import { isFoldOpen } from "./useFold";

const canon = (path: string) => path.replace(/\/+$/, "");

/**
 * The session list without projects: grouped by status (02.13), or the reader's sections then one list (View →
 * Group by Sections). Rows are the same compact one-line rows as the project layout's: status mark, title, then
 * PR, line counts or age.
 */
export function ChatListSidebar({ onHide, onOpenSettings, onOpenAccount, onSearch, onOpenHome, onNewSession, onOpenIssues, onOpenAgents, onOpenPortfolio, onOpenAutomations, onOpenSkills, visibility: visibilityOverrides }: RailProps) {
  const visibility = useResolvedSidebarVisibility(visibilityOverrides);
  const store = useSessionStore();
  const order = useSidebarOrder();
  const portfolioOn = useExperimentalSettings()?.portfolio === true;
  const prefs = usePrefs();
  const { sidebarLayout, sidebarSort } = prefs;
  const byStatus = sidebarLayout === "status";
  const envFilter = prefs.sidebarEnvironment;
  const showLocal = envFilter !== "remote";
  const showRemote = envFilter !== "local";
  const metaHeld = useMetaHeld();
  useAutoPin(store.sessions, prefs.sidebarAutoPin);
  const [error, setError] = useState<string | null>(null);
  const chatsPath = store.chatsPath ? canon(store.chatsPath) : null;
  const filter = useSidebarFilter();
  // Archived conversations never pass a filter; remote project filters render their archived sessions inside their own sections.
  const showArchived = showLocal && (!prefs.sidebarProject || isLocalKey(prefs.sidebarProject)) && store.showArchived && filter.filter === "all";
  // One row per session: a pipeline's reviewer that was opened as a session of its own folds under its author's (PRO-331).
  const pipelines = useIssuePipelines();
  const folded = useMemo(() => legacyReviewerSessions(pipelines, store.sessions), [pipelines, store.sessions]);
  // A bot's chats stay under BotsSidebarSection in both flat list and by-status modes so they never duplicate. What a
  // bot started is listed here like any other session.
  const { bots } = useBotStore();
  const botsShown = visibility.showBots && showLocal;
  const underBots = useMemo(() => splitBotSessions(store.sessions, visibility.showBots ? bots : []).under, [store.sessions, bots, visibility.showBots]);
  const botGroups = useBotSidebarGroups(visibility.showWorkerSessions);
  const hasViewFilter =
    prefs.sidebarLastActivity !== "any" ||
    !prefs.sidebarShowAutomations ||
    !prefs.sidebarShowPlugins;
  const viewFilterSelectedId = hasViewFilter ? store.selectedSessionId : null;
  const aside = useSetAside(store.sessions);
  // Selection only affects what is set aside when the open chat is: then it stays in the list.
  const asideSelectedId = store.selectedSessionId && aside.has(store.selectedSessionId) ? store.selectedSessionId : null;
  const rows = useMemo(
    () =>
      store.sessions.filter(
        (session) =>
          // Set aside, it has its place at the end of the list; the open one never leaves the list.
          (!aside.has(session.id) || session.id === asideSelectedId) &&
          !folded.has(session.id) &&
          !underBots.has(session.id) &&
          (visibility.showWorkerSessions || !isHiddenWorkerSession(session)) &&
          passesSidebarViewFilters(session, prefs, viewFilterSelectedId),
      ),
    [aside, asideSelectedId, folded, underBots, store.sessions, viewFilterSelectedId, visibility.showWorkerSessions, prefs],
  );
  const selectedRow = store.selectedSessionId ? (folded.get(store.selectedSessionId) ?? store.selectedSessionId) : null;
  // Selection only affects live ordering when the selected session itself is archived.
  const archivedSelectedRow = useMemo(() => {
    if (!selectedRow) return null;
    const selected = rows.find((session) => session.id === selectedRow);
    return selected?.archived ? selected.id : null;
  }, [rows, selectedRow]);
  const conversations = useMemo(
    () => orderConversations(filter.active ? rows.filter((session) => filter.shows(session.id)) : rows, archivedSelectedRow, false, sidebarSort, order),
    [filter, rows, archivedSelectedRow, sidebarSort, order],
  );
  const setAsideList = useMemo(() => orderConversations(asideRows(store.sessions, aside, asideSelectedId), null, false, sidebarSort, order), [store.sessions, aside, asideSelectedId, sidebarSort, order]);
  // Dedicated Archived sub-view: keeps archived sessions cleanly out of the active list.
  const archived = useMemo(
    () =>
      archivedConversations(
        rows.filter((session) => filter.filter !== "all" || !filter.active || filter.shows(session.id)),
        sidebarSort,
        order,
      ),
    [rows, filter, sidebarSort, order],
  );
  const onNavView = !store.selectedSessionId && !store.selectedCloudWorkspace;
  const activeNavView = onNavView ? store.view : null;
  // Grouped by sections, pinned sessions leave their section for the Pinned group (02.19); by status, they keep their status.
  const { sections: localSections } = useLocalSections();
  const { pinned, pinnedIds, sectioned, ungroupedConversations, live, removed } = useMemo(() => {
    const nextPinned = byStatus ? [] : conversations.filter((session) => session.pinned);
    const nextPinnedIds = new Set(nextPinned.map((session) => session.id));
    const listed = conversations.filter((session) => !nextPinnedIds.has(session.id));
    // A removed workspace's conversations are kept, but set apart from the live ones under a fold (#696).
    const nextSectioned = groupLocalSessions(listed, localSections);
    const ungrouped = new Set(nextSectioned.ungrouped.map((session) => session.id));
    const nextUngrouped = conversations.filter((session) => ungrouped.has(session.id));
    return {
      pinned: nextPinned,
      pinnedIds: nextPinnedIds,
      sectioned: nextSectioned,
      ungroupedConversations: nextUngrouped,
      live: nextUngrouped.filter((session) => !session.worktreeRemoved),
      removed: nextUngrouped.filter((session) => session.worktreeRemoved),
    };
  }, [byStatus, conversations, localSections]);
  // Resolve project/branch labels once per session/project/workspace change so selection clicks stay O(1) per row.
  const rowLinks = useMemo(() => {
    const map = new Map<string, { branch: string | null; locationLabel: string | undefined }>();
    for (const session of conversations) {
      const link = conversationLink(session, store.projects, chatsPath, store.workspaces);
      map.set(session.id, { branch: link?.branch ?? null, locationLabel: link ? locationOf(link) : undefined });
    }
    return map;
  }, [conversations, store.projects, chatsPath, store.workspaces]);
  const row = (session: SessionEntry, inArchive = false, inPinned = false) => {
    const resolved = rowLinks.get(session.id);
    const link = resolved ? null : conversationLink(session, store.projects, chatsPath, store.workspaces);
    return (
      <ConversationRow
        key={session.id}
        session={session}
        selected={selectedRow === session.id}
        branch={resolved ? resolved.branch : (link?.branch ?? null)}
        locationLabel={resolved ? resolved.locationLabel : (link ? locationOf(link) : undefined)}
        linkTo={null}
        inArchive={inArchive}
        inPinned={inPinned}
      />
    );
  };

  const run = (action: () => Promise<unknown>) => () => {
    action().then(() => setError(null), (cause) => setError(errorMessage(cause)));
  };
  const newChat = run(() => startChat());
  const hasSections = localSections.length > 0;
  const navRef = useRef<HTMLElement | null>(null);
  const scrollRestore = useSidebarScrollRestore(navRef);
  const statusLocalSessions = useMemo(
    () => (showLocal && !showArchived ? conversations.filter((session) => isLocalKey(session.id)) : []),
    [showLocal, showArchived, conversations],
  );
  const liveRowFacts = useSessionRowFacts(statusLocalSessions);
  const { slots, list: sidebarList } = useMemo(() => {
    const slots = new Map<string, number>();
    // Every session has its place in the list; only the rows on screen get a number.
    const list = new Set<string>();
    if (showLocal && !showArchived) {
      const push = (id: string, drawn = true) => {
        list.add(id);
        if (!drawn || slots.size >= 9 || slots.has(id)) return;
        slots.set(id, slots.size + 1);
      };
      // Numbered as drawn: a filter opens every group, and a folded one still shows the open session's row.
      const pushStatusGroups = (items: readonly SessionEntry[], scope: string, foldsOnlyIdle = false, drawn = true) => {
        for (const group of groupSessionsByStatus(items, liveRowFacts, sessionPipelines(pipelines))) {
          const open = filter.active || (foldsOnlyIdle && group.status !== "idle") || isFoldOpen(prefs.sidebarSections, `status:${scope}:${group.status}`, true);
          for (const s of group.sessions) push(s.id, drawn && (open || s.id === store.selectedSessionId));
        }
      };
      if (botsShown) placeBotSessions(botGroups, isFoldOpen(prefs.sidebarSections, "list:bots", true), push);
      if (!byStatus) {
        const pinnedOpen = !visibility.showPinnedHeader || isFoldOpen(prefs.sidebarSections, "pinned", true);
        for (const s of orderConversations(pinned, selectedRow, false, sidebarSort, order)) push(s.id, pinnedOpen);
      }
      for (const { section, items } of sectioned.sections) {
        const sectionOpen = filter.active || isFoldOpen(prefs.sidebarSections, `local-section:${section.id}`, true);
        const sectionItems = order.custom ? customSessionOrder(items, order) : items;
        if (byStatus) {
          pushStatusGroups(sectionItems, `local-section:${section.id}`, false, sectionOpen);
        } else {
          const { shown, folded } = sectionRows(section, sectionItems, { portfolioOn, filtered: filter.active });
          for (const s of shown) push(s.id, sectionOpen);
          for (const s of folded) push(s.id, false);
        }
      }
      if (byStatus) {
        pushStatusGroups(ungroupedConversations, "local");
      } else {
        // The flat list draws active sessions first, then a folding Idle group (ActivityList).
        pushStatusGroups(live, "list", true);
        const removedOpen =
          isFoldOpen(prefs.sidebarSections, "removed-workspaces:chats", false) ||
          filter.active ||
          removed.some((s) => s.id === store.selectedSessionId);
        for (const s of removed) push(s.id, removedOpen);
      }
    }
    return { slots, list: showLocal && !showArchived ? [...list] : null };
  }, [
    showLocal,
    showArchived,
    botsShown,
    botGroups,
    byStatus,
    pinned,
    visibility.showPinnedHeader,
    prefs.sidebarSections,
    selectedRow,
    sidebarSort,
    order,
    sectioned.sections,
    portfolioOn,
    filter.active,
    liveRowFacts,
    pipelines,
    ungroupedConversations,
    live,
    removed,
    store.selectedSessionId,
  ]);
  const shownSlots = useStableSlots(slots);
  // Rows only read quick-jump slots while Meta/Ctrl is held, so keep context identity constant while idle.
  const quickJumpValue = useMemo(
    () => (metaHeld ? { held: true, slots: shownSlots } : QUICK_JUMP_IDLE),
    [metaHeld, shownSlots],
  );
  useSidebarQuickJump(shownSlots, sidebarList, folded);
  // A folded status group keeps the open session's row in view by itself; the other folds are opened for it.
  useRevealSelected(navRef, selectedRow, (id) => {
    if (!showLocal || showArchived) return [];
    const underBot = botsShown ? botFoldsHolding(botGroups, id) : [];
    if (underBot.length) return underBot;
    if (pinnedIds.has(id)) return visibility.showPinnedHeader ? ["pinned"] : [];
    const section = sectioned.sections.find(({ items }) => items.some((session) => session.id === id));
    return section ? [`local-section:${section.section.id}`] : [];
  });

  const openArchivedSubView = () => {
    if (filter.filter !== "all") setSidebarFilter("all");
    setShowArchived(true);
    requestAnimationFrame(() => {
      navRef.current?.querySelector<HTMLElement>('[data-testid="sidebar-archived-view"]')?.focus({ preventScroll: true });
    });
  };

  return (
    <div className="flex h-full min-h-0 w-full shrink-0 flex-col overflow-hidden" data-testid="sidebar-rail">
      <SidebarTitlebar
        onHide={onHide}
        onOpenHome={onOpenHome}
        onSearch={onSearch}
        homeActive={activeNavView === "home"}
      />

      <div className="shrink-0 px-2">
        <AppDestinations
          onOpenHome={onOpenHome}
          onNewSession={onNewSession}
          onSearch={onSearch}
          onOpenIssues={onOpenIssues}
          onOpenAgents={onOpenAgents}
          onOpenPortfolio={onOpenPortfolio}
          onOpenAutomations={onOpenAutomations}
          onOpenSkills={onOpenSkills}
          visibility={visibility}
        />
      </div>

      {error && <div className="mx-2 mt-1.5 shrink-0 rounded-control px-2.5 py-1.5 text-body text-pill-error-fg ring-1 ring-inset ring-pill-error-border">{error}</div>}

      <SidebarOrderError />
      <SidebarVisibilityContext.Provider value={visibility}>
      <QuickJumpContext.Provider value={quickJumpValue}>
      <nav
        ref={navRef}
        onScroll={scrollRestore.onScroll}
        onKeyDown={handleSidebarListKeyDown}
        className="mt-2 min-h-0 flex-1 basis-0 overflow-y-auto overscroll-contain scrollbar-thin scrollbar-gutter-stable px-2 pb-2"
        aria-label="Conversations"
        data-testid="conversation-list"
      >
        {showArchived ? (
          <ArchivedSidebarView
            sessions={showLocal ? archived : []}
            projects={store.projects}
            chatsPath={chatsPath}
            workspaces={store.workspaces}
            selectedId={selectedRow}
            groupByStatus={byStatus}
            onBack={() => setShowArchived(false)}
          />
        ) : null}
        {showArchived && showRemote && (
          // Machines' and organizations' archives are reachable here too (cloud lists show only archived sessions while it is on).
          <>
            <MachinesSection archivedOnly />
            <CloudOrganizations onOpenOrganizations={() => onOpenSettings("organizations")} />
          </>
        )}
        {showArchived ? null : (
        <>
        {/* Bots (SuperDesign 45.01): expandable per-bot session tree above Sessions in both flat list and by-status modes. */}
        {botsShown && <BotsSidebarSection groups={botGroups} />}
        <ListHeading label="Sessions" note={byStatus ? "by status" : hasSections ? "sections" : undefined} actions={<ViewMenu />} />
        {/* One drag scope: sessions move between the sections and the main list (PRO-174). */}
        {showLocal && (
          <SidebarDragScope>
          <PinnedGroup sessions={pinned} selectedId={selectedRow} showArchived={false}>{(session) => row(session, false, true)}</PinnedGroup>
          <LocalSidebarSections groups={sectioned.sections} filtered={filter.active} statusFiltered={filter.filter !== "all"} groupByStatus={byStatus} renderSession={(session) => row(session)} />
          {conversations.length === 0 && filter.active ? (
            // Nothing local passed; the organizations below may still hold something that did.
            filter.count === 0 ? <FilteredEmpty text={filter.empty} /> : null
          ) : conversations.length === 0 && !hasSections ? (
            <button
              type="button"
              onClick={newChat}
              className="flex w-full flex-col items-center gap-1 rounded-lg px-3 py-6 text-center text-support text-faint outline-none hover:text-muted-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
            >
              <SquarePen className="size-4" />
              Start a chat.
            </button>
          ) : (
            <>
              {hasSections && (byStatus ? ungroupedConversations : live).length > 0 && <ListHeading label="Other sessions" className="mt-3" />}
              <ul className="flex flex-col" aria-label="Sessions">
                {byStatus ? <SortableStatusGroups sessions={ungroupedConversations} onAdd={onNewSession} filtered={filter.filter !== "all"}>{(session) => row(session)}</SortableStatusGroups> : <SortableActivityList sessions={live} filtered={filter.filter !== "all"}>{(session) => row(session)}</SortableActivityList>}
                {!byStatus && removed.length > 0 && (
                  <RemovedWorkspaces
                    id="chats"
                    count={new Set(removed.map((session) => session.removedWorkspace?.path ?? session.id)).size}
                    opened={filter.active || removed.some((session) => session.id === store.selectedSessionId)}
                  >
                    <SidebarSortList items={removed.map((s) => ({ id: s.id, name: conversationTitle(s) }))}>{removed.map((session) => row(session))}</SidebarSortList>
                  </RemovedWorkspaces>
                )}
              </ul>
            </>
          )}
          </SidebarDragScope>
        )}
        {showRemote && (
          <>
            <MachinesSection />
            <CloudOrganizations onOpenOrganizations={() => onOpenSettings("organizations")} />
          </>
        )}
        {showLocal && <SetAsideList sessions={setAsideList}>{(session) => row(session)}</SetAsideList>}
        </>
        )}
      </nav>
      </QuickJumpContext.Provider>
      </SidebarVisibilityContext.Provider>

      <AnnouncementCard />
      <SidebarBulkBar sessions={store.sessions} listRef={navRef} />
      {!showArchived && showLocal && (
        <ArchivedFooterEntry count={archived.length} onOpen={openArchivedSubView} />
      )}
      <SidebarFooter
        showAccountFooter={visibility.showAccountFooter}
        onOpenAccount={onOpenAccount}
        onOpenSettings={onOpenSettings}
      />
    </div>
  );
}
