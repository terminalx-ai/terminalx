import { goesOnByItself, tabNeedsPerson } from "@terminalx/portable/goesOn";
import { basename } from "@/lib/paths";
import { MultiOrgPresenceFaces, OwnerProfile, PresenceFaces, TEAM_VIEWS, ownerFilterText, useTeamOverview, type OwnerFilter } from "./TeamOverview";
import { ThisComputer } from "@/lib/platform";
import { botNameOf } from "@/lib/botChats";
import { useBotStore } from "@/lib/bots";
import { useCloudCatalog } from "@/lib/cloudCatalog";
import { loadRosterIn, usePeople, userIdForEmail } from "@/lib/cloudPeople";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Check, Cloud, Laptop, LayoutList, Monitor } from "@/icons";
import { AgentMark } from "@/components/AgentMark";
import { Button } from "@/components/ui/button";
import { DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/menu";
import { Blank, Notice, PageHeader, Toolbar } from "@/components/ui/page";
import { AgentCard, AgentCardSkeleton, CloudAgentCard, MachineAgentCard } from "@/components/dashboard/AgentCard";
import { MachineIcon, MachineStateMark } from "@/components/machines/connectionStatus";
import { hasEscapeOverlay, useHotkey } from "@/lib/hotkeys";
import { openNewSession, selectSession, useSessionStore } from "@/lib/sessions";
import { useSessionSummaries } from "@/lib/summaries";
import {
  automationStaysInSight,
  bucketSessions,
  COLUMNS,
  DASHBOARD_STATES,
  filterSessions,
  tableColumns,
  nextDashboardSort,
  sessionColumn,
  sortDashboardRows,
  DONE_PAGE,
  NO_FILTERS,
  toggleFilter,
  type ColumnId,
  type DashboardSession,
  type DashboardState,
  type DashboardFilters,
  type DashboardSort,
  type Inclusion,
} from "@/lib/dashboard";
import { sessionStatus, statusText } from "@terminalx/portable/sessionStatus";
import { useAccount } from "@/lib/account";
import { phase2Ready } from "@/lib/phase2Readiness";
import { useDataPrivacy } from "@/lib/dataPrivacy";
import { cloudPresence, useCloudPresenceVersion } from "@/lib/cloudPresence";
import { usePref } from "@/lib/prefs";
import { DEFAULT_DASHBOARD_PREFERENCES } from "@terminalx/portable/dashboard";
import { useDashboardPrs } from "@/lib/dashboardPrs";
import { pipelineStatusText } from "./AutopilotCard";
import { SessionTable, type SessionPlace, type SessionTableRow, type SessionTableHandle } from "./SessionTable";
import { ActiveNow, FilterCheck, FilterGroup, FilterMenu, InclusionFilter, inclusionText, isActive, OwnerItems, TableOptions, TeamViewItems, type OverviewPerson } from "./OverviewToolbar";
import { BoardColumn, OverviewList, type EntryContext, type OverviewEntry } from "./OverviewList";
import { readyToReview, type OverviewSession } from "./sessionFacts";
import { TicketCard, ticketOpens } from "./TicketCard";
import { TicketDay } from "./TicketDay";
import { TicketTable } from "./TicketTable";
import { overviewTickets, ticketMatches, ticketRepository, ticketSessions, ticketSummary, ticketTitle, type TicketView } from "./overviewTickets";
import { useLastLooked } from "./useLastLooked";
import { Segmented } from "@/components/ui/controls";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { dismissTicket, useTickets } from "@/lib/tickets";
import type { TicketPlace } from "@terminalx/portable/tickets";
import { cn } from "@/lib/cn";
import { isCloudDashboardSession, openCloudSession, attentionTab, useCloudDashboard } from "@/lib/cloudDashboard";
import { isMachineDashboardSession, machineAttentionTab, openMachineSession, useMachineDashboard } from "@/lib/machineDashboard";
import { useMachineConnections } from "@/lib/machineConnections";
import { machineSectionKey } from "@/types/target";
import type { SessionEntry } from "@/types/session";
import { isQuickChat, QUICK_CHATS_LABEL, sessionProjectName } from "@/lib/quickChats";
import { useOrganizationVisibility } from "@/lib/organizationVisibility";
import { useSessionPipelines, withPipelines } from "@/lib/issuePipeline";
import { visibleDashboardSessions } from "@/lib/organizationSessions";
import { useSessionRowFacts } from "@/lib/sessionRowStatus";
import { teamArtifactOrg, useOpenTeamArtifact } from "@/lib/teamArtifacts";
import { TeamPanel, TeamPanelShowStrip } from "@/components/teamArtifacts/TeamPanel";
import { ArtifactHistory, ArtifactViewer } from "@/components/teamArtifacts/ArtifactViewer";

type CardSession = OverviewSession;

function openCard(session: CardSession) {
  // A cloud card opens its session on the tab that wants the reader, and only looks: nothing wakes it.
  if (isCloudDashboardSession(session)) openCloudSession(session.key, attentionTab(session)?.tabId);
  // A machine card opens its session in the machine's view, on the tab that wants the reader.
  else if (isMachineDashboardSession(session)) openMachineSession(session.key, machineAttentionTab(session)?.tabId);
  else selectSession(session.id);
}

type BoardEntry = OverviewEntry;

function openTicket(view: TicketView<CardSession>) {
  if (view.session) openCard(view.session);
  else {
    const url = ticketOpens(view)?.url;
    if (url) void openExternalWebUrl(url);
  }
}

function ticketPlaceOf({ kind, id }: TicketPlace): Exclude<Place, "all"> {
  return kind === "here" ? "local" : kind === "cloud" ? "cloud" : machineSectionKey(id);
}

/** The All machines menu's choice: every session, this Mac's, the cloud's, or one machine's (`machine:<id>`). */
type Place = "all" | "local" | "cloud" | `machine:${string}`;

function placeOf(session: CardSession): Exclude<Place, "all"> {
  if (isCloudDashboardSession(session)) return "cloud";
  if (isMachineDashboardSession(session)) return machineSectionKey(session.machineId);
  return "local";
}

/**
 * The Overview: which sessions need the reader now, then what is being worked on, what is ready to look at, and the
 * rest. The sidebar answers "what is in this project"; this answers "where should I be looking", over every project,
 * the cloud and paired machines. As a list it is in that order; as a board side by side; as a table to sort.
 */
/** The dashboard filter that stands for every quick chat: no project path can be this. */
const QUICK_CHATS_FILTER = "quick:";
const ARCHIVED_STATE = DASHBOARD_STATES.filter((state) => state.id === "archived");
const ALL_BOARD_COLUMNS = [...COLUMNS, ...ARCHIVED_STATE];

/** Whether any active automation is working while hidden by the default automations filter, without bucketing or sorting. */
export function hasHiddenWorkingAutomation(sessions: readonly DashboardSession[]): boolean {
  return sessions.some((session) =>
    !session.archived
    && session.tabs.length > 0
    && !!session.automation
    && !automationStaysInSight(session)
    && sessionColumn(session) === "working",
  );
}

/** Build the people picker entries in a single O(S) pass over legacy sessions. */
export function computeOverviewPeople(
  legacySessions: readonly CardSession[],
  cloudOwners: ReadonlyMap<string, { userId: string }>,
  owners: ReadonlyMap<string, string>,
  teamOwners: ReadonlyMap<string, string> | undefined,
  localOwner: string,
): OverviewPerson[] {
  const byOwner = new Map<string, OverviewPerson>();
  for (const session of legacySessions) {
    const id = cloudOwners.get(session.id)?.userId ?? session.ownerId;
    if (!id) continue;
    let entry = byOwner.get(id);
    if (!entry) {
      entry = { id, name: owners.get(id) ?? teamOwners?.get(id) ?? id, you: id === localOwner, activeAt: null, working: false };
      byOwner.set(id, entry);
    }
    if (!session.archived) {
      const ts = session.lastMessageAt ?? session.modified;
      if (entry.activeAt === null || ts > entry.activeAt) entry.activeAt = ts;
      if (!entry.working && session.tabs.some((tab) => tab.status === "in_progress" || goesOnByItself(tab))) entry.working = true;
    }
  }
  return [...byOwner.values()].sort((a, b) => Number(b.you) - Number(a.you) || a.name.localeCompare(b.name));
}

export function AgentDashboard() {
  const store = useSessionStore();
  const { bots } = useBotStore();
  const [query, setQuery] = useState("");
  const [filters, setFilters] = useState<DashboardFilters>(NO_FILTERS);
  const [limits, setLimits] = useState<Partial<Record<DashboardState, number>>>({});
  const listRef = useRef<HTMLDivElement>(null);
  const tableRef = useRef<HTMLDivElement>(null);
  const tableNavigation = useRef<SessionTableHandle>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [boardFocusSignal, setBoardFocusSignal] = useState(0);
  const [preferences, setPreferences] = usePref("dashboard");
  const searchRef = useRef<HTMLInputElement>(null);
  const { status } = useAccount();
  const privacy = useDataPrivacy();
  const catalog = useCloudCatalog();
  const presenceVersion = useCloudPresenceVersion();
  const personName = usePeople(false);

  const cloud = useCloudDashboard(true);
  const pipelines = useSessionPipelines();
  const { visibleIds, selectedOrganization } = useOrganizationVisibility();
  const readyOrgs = useMemo(() => new Set([...visibleIds].filter((org) => !privacy.enabled && phase2Ready(status, org, "presence"))), [visibleIds, status, privacy.enabled]);
  const hasReadyOrg = readyOrgs.size > 0;
  const showLegacyPeople = !hasReadyOrg || readyOrgs.size < visibleIds.size;
  const mixedReadiness = hasReadyOrg && showLegacyPeople;
  const teamOrg = selectedOrganization ?? null;
  const teamPresenceReady = teamOrg !== null && readyOrgs.has(teamOrg);
  const localOwner = catalog.viewerUserId ?? (showLegacyPeople ? userIdForEmail(status.identity?.email) : null) ?? "local";
  const visibleCloud = useMemo(() => visibleDashboardSessions(withPipelines(cloud, pipelines), visibleIds, query), [cloud, pipelines, visibleIds, query]);
  // Sessions on paired machines (PRO-346): none while no machine is paired.
  const machineSessions = useMachineDashboard(true);
  const { machines: pairedMachines, states: machineStates } = useMachineConnections();
  const hasPairedMachines = pairedMachines.length > 0;
  const showWhere = hasPairedMachines || hasReadyOrg;
  const [placeChoice, setPlace] = useState<Place>("all");
  const place: Place = hasPairedMachines && (placeChoice === "all" || placeChoice === "local" || placeChoice === "cloud" || pairedMachines.some((m) => machineSectionKey(m.machineId) === placeChoice)) ? placeChoice : "all";
  const localFacts = useSessionRowFacts(store.sessions);
  const everywhere = useMemo<CardSession[]>(() => [
    ...withPipelines(store.sessions.map((session) => ({ ...session, ownerId: localOwner, rowStatus: localFacts[session.id] ?? session.rowStatus })), pipelines),
    ...visibleCloud,
    ...(hasPairedMachines ? withPipelines(machineSessions, pipelines) : []),
  ], [store.sessions, visibleCloud, hasPairedMachines, machineSessions, localOwner, localFacts, pipelines]);
  const sessions = useMemo(() => (place === "all" ? everywhere : everywhere.filter((session) => placeOf(session) === place)), [everywhere, place]);
  // The menu's counts: sessions with an agent that are not archived, wherever the other filters stand.
  const placeCounts = useMemo(() => {
    const counts = new Map<Place, number>();
    for (const session of everywhere) {
      if (session.archived || !session.tabs.length) continue;
      const at = placeOf(session);
      counts.set(at, (counts.get(at) ?? 0) + 1);
      counts.set("all", (counts.get("all") ?? 0) + 1);
    }
    return counts;
  }, [everywhere]);
  const hasCloud = visibleCloud.length > 0;
  const machineById = useMemo(() => new Map(pairedMachines.map((machine) => [machine.machineId, machine])), [pairedMachines]);
  const localLive = useMemo(() => sessions.filter((s) => !isCloudDashboardSession(s) && !isMachineDashboardSession(s) && !s.archived && s.tabs.length > 0), [sessions]);
  const archivedShown = (filters.archived ?? "hide") !== "hide";
  const remoteLive = useMemo(() => sessions.filter((s) => (isCloudDashboardSession(s) || isMachineDashboardSession(s)) && !s.archived && s.tabs.length > 0), [sessions]);
  // Cloud projects to filter by and name: `cloud:<orgId>:<identity>` → "acme/api · Acme".
  const cloudProjects = useMemo(() => {
    const names = new Map<string, string>();
    for (const s of visibleCloud) names.set(s.projectKey, `${s.projectName} · ${s.orgName}`);
    // A machine's projects the same way: `machine:<machineId>:<projectId>` → "terminalx · Mac mini".
    if (hasPairedMachines) for (const s of machineSessions) names.set(s.projectKey, `${s.projectName} · ${s.machineName}`);
    return names;
  }, [visibleCloud, hasPairedMachines, machineSessions]);

  // Quick chats have no project. They are named, searched and filtered as one group, under a key no path can be.
  const quickPaths = useMemo(() => new Set(store.sessions.filter(isQuickChat).map((s) => s.projectPath)), [store.sessions]);
  const hasQuickChats = store.sessions.some(isQuickChat);
  const projectName = useCallback(
    (path: string) => (quickPaths.has(path) ? QUICK_CHATS_LABEL : (cloudProjects.get(path) ?? store.projects.find((p) => p.path === path)?.name ?? basename(path))),
    [store.projects, cloudProjects, quickPaths],
  );
  // The filter holds project paths; choosing "Quick chats" stands for every quick chat's own path.
  const pathFilters = useMemo(
    // The key itself stays in the list: with no quick chat left it still matches nothing, rather than turning the filter off.
    () => ({ ...filters, projects: filters.projects.includes(QUICK_CHATS_FILTER) ? [...filters.projects, ...quickPaths] : filters.projects }),
    [filters, quickPaths],
  );
  const cloudOwners = useMemo(() => {
    const owners = new Map<string, { userId: string; name: string | null; photoUrl: string | null }>();
    if (privacy.enabled) return owners;
    for (const session of visibleCloud) {
      const org = catalog.orgs[session.orgId];
      const workspace = org?.workspaces.find((item) => item.workspace.id === session.workspaceId)?.workspace;
      const userId = workspace?.createdBy ?? session.ownerId;
      if (!userId) continue;
      const presence = cloudPresence.snapshot(session.orgId);
      const projectedOwner = org?.source === "live" && !org.error
        && readyOrgs.has(session.orgId) && presence.state === "live"
        ? presence.workspaces.find((row) => row.workspaceId === session.workspaceId)?.owner : undefined;
      const person = [workspace?.creator, projectedOwner].find((person) => person?.userId === userId);
      owners.set(session.id, { userId, name: person?.displayName?.trim() || null, photoUrl: person?.photoUrl ?? null });
    }
    return owners;
  }, [catalog, visibleCloud, presenceVersion, privacy.enabled, readyOrgs]);
  const usesLegacyPeople = useCallback((session: CardSession) =>
    isCloudDashboardSession(session) ? !readyOrgs.has(session.orgId) : showLegacyPeople, [readyOrgs, showLegacyPeople]);
  const legacySessions = useMemo(() => sessions.filter(usesLegacyPeople), [sessions, usesLegacyPeople]);
  const ownerLabels = new Map<string, string>();
  if (store.sessions.length) ownerLabels.set(localOwner, "You");
  for (const session of sessions) {
    const owner = cloudOwners.get(session.id);
    const userId = owner?.userId ?? session.ownerId;
    if (userId) ownerLabels.set(userId, userId === "local" || userId === catalog.viewerUserId ? "You"
      : owner?.name ?? ownerLabels.get(userId) ?? personName(userId));
  }
  const ownerNames = JSON.stringify([...ownerLabels]);
  const owners = useMemo(() => new Map<string, string>(JSON.parse(ownerNames)), [ownerNames]);
  const baseFiltered = useMemo(
    () => filterSessions(sessions, { query, filters: pathFilters, projectName }).flatMap((session) => {
      const ownerId = cloudOwners.get(session.id)?.userId ?? session.ownerId;
      if (usesLegacyPeople(session) && preferences.owners.length && !preferences.owners.includes(ownerId ?? "")) return [];
      return [ownerId === session.ownerId ? session : { ...session, ownerId }];
    }),
    [sessions, query, pathFilters, projectName, cloudOwners, usesLegacyPeople, preferences.owners],
  );
  // Keep the scoped picker independent of search and the legacy people filter.
  const teamOwners = mixedReadiness ? new Map(sessions.flatMap((row) => {
    if (!isCloudDashboardSession(row) || row.orgId !== teamOrg) return [];
    const id = cloudOwners.get(row.id)?.userId ?? row.ownerId;
    return id && owners.has(id) ? [[id, owners.get(id)!] as const] : [];
  })) : owners;
  const tickets = useTickets();
  const [onlyTickets, setOnlyTickets] = useState(false);
  const ticketsOnly = tickets.inUse && onlyTickets;
  const team = useTeamOverview(baseFiltered, teamOrg, teamOwners, !teamPresenceReady, mixedReadiness, {
    ownerFilter: teamPresenceReady ? "internal" : "external",
    counts: !ticketsOnly,
  });
  const hideAutomations = (filters.automations ?? "hide") === "hide";
  const hiddenWorkingAutomations = useMemo(() => hideAutomations && hasHiddenWorkingAutomation(everywhere), [hideAutomations, everywhere]);
  // Tickets of every place, each in place of the sessions that work on it.
  const lookedAt = useLastLooked();
  const [earlierDays, setEarlierDays] = useState(false);
  const today = new Date().toDateString();
  // eslint-disable-next-line react-hooks/exhaustive-deps -- a new day files them anew
  const now = useMemo(() => new Date(), [today, tickets]);
  const allTickets = useMemo(() => overviewTickets(tickets.cards, everywhere, { now, lookedAt, earlier: ticketsOnly && earlierDays }), [tickets, everywhere, now, lookedAt, ticketsOnly, earlierDays]);
  const ticketPlaceName = useCallback((at: TicketPlace) => {
    if (at.kind === "here") return ThisComputer;
    if (at.kind === "machine") return machineById.get(at.id)?.name ?? "A paired machine";
    const org = status.state === "signed-in" ? status.organizations?.find((each) => each.id === at.id)?.name : null;
    return org ? `Cloud · ${org}` : "Cloud";
  }, [machineById, status]);
  const ticketMachine = useCallback((at: TicketPlace) => (at.kind === "machine" ? machineById.get(at.id) ?? null : null), [machineById]);
  const shownTickets = useMemo(() => {
    if (filters.archived === "only") return [];
    // A ticket passes by any run on it. A project, an agent or a person is a session's to have, so there it passes by one of its sessions; without any, only while nobody asks for one.
    const narrowed = team.scoped || pathFilters.projects.length > 0 || pathFilters.harnesses.length > 0 || (showLegacyPeople && preferences.owners.length > 0);
    const passing = new Set(filterSessions(everywhere, { query: "", filters: { ...pathFilters, columns: [], automations: "show", archived: "show" }, projectName })
      .filter((session) => !usesLegacyPeople(session) || !preferences.owners.length || preferences.owners.includes(cloudOwners.get(session.id)?.userId ?? session.ownerId ?? "")).map((session) => session.id));
    const inView = team.scoped ? new Set(team.rows.map((session) => session.id)) : passing;
    // A branch or a title is the session's: a search that finds it finds the ticket that stands for it.
    const found = new Set(query.trim() ? filterSessions(everywhere, { query, filters: { ...NO_FILTERS, automations: "show", archived: "show" }, projectName }).map((session) => session.id) : []);
    return allTickets.views.filter(({ ticket, column }) => (place === "all" || [ticket, ...ticket.others].some((run) => ticketPlaceOf(run.place) === place))
      && (!filters.columns.length || filters.columns.includes(column))
      && (!narrowed || ticketSessions(ticket).some((id) => passing.has(id) && inView.has(id)))
      && (ticketMatches(ticket, ticketPlaceName, query) || ticketSessions(ticket).some((id) => found.has(id))));
  }, [allTickets, everywhere, filters, pathFilters, showLegacyPeople, preferences.owners, projectName, usesLegacyPeople, cloudOwners, place, ticketPlaceName, query, team.scoped, team.rows]);
  const hiddenOrganizations = useMemo(() => [...new Set(allTickets.views.flatMap(({ ticket: { place: at } }) => (at.kind === "cloud" && !visibleIds.has(at.id) ? [ticketPlaceName(at).replace(/^Cloud · /, "")] : [])))], [allTickets, visibleIds, ticketPlaceName]);
  const filtered = useMemo(() => (ticketsOnly ? [] : filters.archived === "only" ? team.rows : team.rows.filter((session) => !allTickets.folded.has(session.id))), [ticketsOnly, filters.archived, team.rows, allTickets]);
  const buckets = useMemo(() => {
    const sessions = { ...bucketSessions(filtered), archived: filtered.filter((s) => s.archived).sort((a, b) => b.modified.localeCompare(a.modified)) };
    const entries = (id: DashboardState): BoardEntry[] => {
      const cards = sessions[id].map((session): BoardEntry => ({ id: session.id, at: session.modified, session }));
      const own = shownTickets.filter((view) => view.column === id).map((ticket): BoardEntry => ({ id: ticket.id, at: new Date(ticket.at).toISOString(), ticket }));
      return own.length ? [...own, ...cards].sort((a, b) => b.at.localeCompare(a.at)) : cards;
    };
    return { needs: entries("needs"), working: entries("working"), done: entries("done"), "not-started": entries("not-started"), archived: entries("archived") } satisfies Record<DashboardState, BoardEntry[]>;
  }, [filtered, shownTickets]);
  const boardColumns = filters.archived === "only" ? ARCHIVED_STATE : filters.archived === "show" ? ALL_BOARD_COLUMNS : COLUMNS;
  const shown = useMemo(() => Object.fromEntries(DASHBOARD_STATES.map(({ id }) => [id, id === "done" ? buckets.done.slice(0, limits.done ?? DONE_PAGE) : buckets[id]])) as typeof buckets, [buckets, limits.done]);
  const boardCards = useMemo(() => boardColumns.flatMap(({ id }) => shown[id]), [boardColumns, shown]);
  // The list splits what is done: something to look at stays in sight, the rest is history.
  const groups = useMemo(() => {
    const at = now.getTime();
    const review = buckets.done.filter(({ session, ticket }) => (ticket ? ticket.fresh : readyToReview(session, at)));
    const kept = new Set(review.map(({ id }) => id));
    return { needs: buckets.needs, working: buckets.working, review, rest: [...buckets.done.filter(({ id }) => !kept.has(id)), ...buckets["not-started"]].sort((a, b) => b.at.localeCompare(a.at)), archived: buckets.archived };
  }, [buckets, now]);
  // Only local sessions whose rendered row or card displays a summary need disk tail reads.
  // In list view, Earlier (`rest`) and Archived are rendered quiet without summaries; table view shows none.
  const summarySessions = useMemo<SessionEntry[]>(() => {
    if (preferences.view === "table") return [];
    const visible = preferences.view === "list"
      ? [...groups.needs, ...groups.working, ...groups.review]
      : boardCards;
    const local: SessionEntry[] = [];
    for (const entry of visible) {
      const s = entry.session;
      if (s && !isCloudDashboardSession(s) && !isMachineDashboardSession(s)) local.push(s);
    }
    return local;
  }, [preferences.view, groups, boardCards]);
  const summaries = useSessionSummaries(summarySessions, store.loaded && summarySessions.length > 0);
  // Everyone with a session here, and how recently they worked: the people picker and Active now.
  const people = useMemo<OverviewPerson[]>(
    () => computeOverviewPeople(legacySessions, cloudOwners, owners, team.owners, localOwner),
    [owners, team.owners, legacySessions, cloudOwners, localOwner],
  );
  const legacyOrgs = JSON.stringify([...new Set(visibleCloud.filter(usesLegacyPeople).map((session) => session.orgId))].sort());
  useEffect(() => {
    for (const orgId of JSON.parse(legacyOrgs) as string[]) void loadRosterIn(orgId).catch(() => undefined);
  }, [legacyOrgs]);
  // Pull requests are this Mac's index: a machine's sessions are not in it.
  const prSessions = useMemo(() => filtered.filter((s) => !isMachineDashboardSession(s)), [filtered]);
  const prs = useDashboardPrs(prSessions, preferences.view === "table");
  const columns = tableColumns(showWhere);
  // A sort by Where while it is not offered falls back to the default.
  const sort: DashboardSort = !showWhere && preferences.sort.column === "where" ? DEFAULT_DASHBOARD_PREFERENCES.sort : preferences.sort;

  // Agents to filter by: the ones actually in use, plus whatever is installed.
  const harnesses = useMemo(() => {
    const used = new Set(sessions.flatMap((s) => s.tabs.map((t) => t.harness)));
    for (const h of store.harnesses) if (h.available) used.add(h.id);
    return [...used].map((id) => ({ id, name: store.harnesses.find((h) => h.id === id)?.name ?? id }));
  }, [sessions, store.harnesses]);
  const agentName = useCallback(
    (s: CardSession) => {
      const tab = isCloudDashboardSession(s) ? attentionTab(s) : isMachineDashboardSession(s) ? machineAttentionTab(s) : (s.tabs.find((t) => t.id === s.activeTab) ?? s.tabs[0]);
      if (!tab) return "Agent";
      return tab.title ?? store.harnesses.find((h) => h.id === tab.harness)?.name ?? tab.harness;
    },
    [store.harnesses],
  );

  const workspaceByPath = useMemo(() => new Map(Object.values(store.workspaces ?? {}).flat().map((workspace) => [workspace.path, workspace])), [store.workspaces]);
  const harnessNames = useMemo(() => new Map(store.harnesses.map((harness) => [harness.id, harness.name])), [store.harnesses]);
  const tableRows = useMemo<SessionTableRow[]>(() => preferences.view === "table" ? sortDashboardRows<SessionTableRow>(filtered.map((session): SessionTableRow => {
    const local = !isCloudDashboardSession(session) && !isMachineDashboardSession(session);
    const at: SessionPlace = isCloudDashboardSession(session) ? { kind: "cloud" }
      : isMachineDashboardSession(session) ? { kind: "machine", machine: machineById.get(session.machineId) ?? null } : { kind: "local" };
    const owner = cloudOwners.get(session.id);
    const ownerName = owner ? owner.name ?? owners.get(owner.userId) ?? null : null;
    const showPresence = isCloudDashboardSession(session) && readyOrgs.has(session.orgId);
    const workspace = local && !session.worktreeRemoved ? workspaceByPath.get(session.cwd) : undefined;
    const recorded = [...(prs.get(session.id) ?? [])].sort((a, b) => a.number - b.number || a.url.localeCompare(b.url));
    const additions = workspace ? workspace.branchAdditions ?? workspace.additions : null;
    const deletions = workspace ? workspace.branchDeletions ?? workspace.deletions : null;
    // A tab that waits on the reader says so itself; an active turn supersedes a pipeline stop until that turn ends.
    const waits = session.tabs.some((tab) => tabNeedsPerson(tab));
    const works = !waits && session.tabs.some((tab) => tab.status === "in_progress" || goesOnByItself(tab));
    const pipeline = waits || (works && session.pipeline?.group === "needs") ? null : session.pipeline ?? null;
    return {
      id: session.id,
      session,
      pipeline,
      needsPerson: pipeline?.group === "needs",
      // The session's own status, as its badge reads it ('Checks failing · PR #781'), not the board's bucket.
      status: pipeline ? pipelineStatusText(pipeline) : statusText(sessionStatus(session.rowStatus ?? session)),
      name: session.title,
      project: (local && botNameOf(session, bots)) || projectName(session.projectPath),
      ...(showWhere ? { where: isMachineDashboardSession(session) ? session.machineName : at.kind === "cloud" ? "Cloud" : ThisComputer, place: at } : {}),
      branch: session.worktreeRemoved ? session.removedWorkspace?.branch ?? null : session.branch ?? null,
      agent: [...new Set(session.tabs.map((tab) => harnessNames.get(tab.harness) ?? tab.harness))].join(", "),
      agentId: session.tabs[0]?.harness ?? null,
      pr: recorded[0]?.number ?? null,
      prs: recorded,
      additions, deletions,
      changes: additions === null || deletions === null ? null : additions + deletions,
      owner: showPresence ? (owner?.userId === catalog.viewerUserId ? "You" : ownerName) : session.ownerId ? owners.get(session.ownerId) ?? null : null,
      ownerCell: isCloudDashboardSession(session) ? (session.ownerId
        ? <OwnerProfile orgId={session.orgId} userId={session.ownerId} name={showPresence ? ownerName : owners.get(session.ownerId) ?? "Owner unavailable"} photoUrl={showPresence ? owner?.photoUrl : undefined} avatarOnly={showPresence} />
        : "Owner unavailable") : undefined,
      locationCell: showPresence ? <span className="flex min-w-0 items-center gap-1.5 text-support text-muted-foreground"><Cloud aria-hidden className="size-[13px] shrink-0 text-info" /><span className="min-w-0 truncate">Cloud</span><PresenceFaces orgId={session.orgId} workspaceId={session.workspaceId} quiet /></span> : undefined,
      // A cloud row's last activity is its workspace's own lastActivityAt and nothing else:
      // absent or invalid stays unknown rather than borrowing another time (docs/PHASE2-PRESENCE-UI.md).
      updated: isCloudDashboardSession(session) ? cloudLastActive(catalog.orgs[session.orgId]?.workspaces.find((item) => item.workspace.id === session.workspaceId)?.workspace.lastActivityAt) : session.lastMessageAt ?? session.modified,
      created: session.created ?? null,
    };
  }).concat(shownTickets.map((view): SessionTableRow => ({
    id: view.id, pipeline: ticketSummary(view), needsPerson: view.column === "needs", status: view.headline.label, name: ticketTitle(view.ticket),
    project: ticketRepository(view.ticket)?.split("/").at(-1) ?? null,
    ...(showWhere ? { where: ticketPlaceName(view.ticket.place), place: view.ticket.place.kind === "machine" ? { kind: "machine", machine: ticketMachine(view.ticket.place) } : { kind: view.ticket.place.kind === "cloud" ? "cloud" : "local" } } : {}),
    branch: null, agent: null, pr: view.ticket.pr?.number ?? null, prs: view.ticket.pr?.url ? [{ number: view.ticket.pr.number, url: view.ticket.pr.url }] : [],
    additions: null, deletions: null, changes: null, owner: null, updated: view.at ? new Date(view.at).toISOString() : null, created: view.ticket.takenAt ? new Date(view.ticket.takenAt).toISOString() : null,
  }))), sort) : [], [shownTickets, ticketPlaceName, ticketMachine, filtered, workspaceByPath, harnessNames, prs, cloudOwners, owners, projectName, bots, sort, preferences.view, showWhere, machineById, catalog, readyOrgs]);

  const ticketRows = useMemo(() => {
    const rank: ColumnId[] = ["needs", "working", "not-started", "done"];
    return [...shownTickets].sort((a, b) => rank.indexOf(a.column) - rank.indexOf(b.column) || b.at - a.at);
  }, [shownTickets]);
  const openRow = (id: string) => {
    const ticket = shownTickets.find((view) => view.id === id);
    if (ticket) return openTicket(ticket);
    const session = filtered.find((s) => s.id === id);
    if (session) openCard(session);
  };

  // The sidebar and the side panel have arrows and Enter of their own: this page has them while nothing else has the focus.
  const focusIsElsewhere = () => {
    const active = document.activeElement;
    return !!active && active !== document.body && !listRef.current?.contains(active);
  };
  // Keep selection by identity when rows reorder, filters change, or the view switches.
  const move = (dColumn: number, dRow: number) => {
    if (overlayIsOpen() || focusIsElsewhere()) return false;
    if (preferences.view === "table") {
      if (!dRow) return false;
      const rows: readonly { id: string }[] = ticketsOnly ? ticketRows : tableRows;
      const index = rows.findIndex((row) => row.id === cursor);
      const next = index < 0 ? 0 : Math.max(0, Math.min(rows.length - 1, index + dRow));
      const id = rows[next]?.id ?? null;
      setCursor(id);
      if (id) tableNavigation.current?.focusRow(id);
      return true;
    }
    if (preferences.view === "list") {
      if (!dRow) return false;
      const rows = [...(listRef.current?.querySelectorAll<HTMLElement>("[data-row]") ?? [])].filter((row) => !row.closest("[inert]"));
      const index = rows.findIndex((row) => row.contains(document.activeElement));
      const next = rows[index < 0 ? 0 : Math.max(0, Math.min(rows.length - 1, index + dRow))];
      next?.querySelector<HTMLElement>(".tx-row-target")?.focus();
      next?.scrollIntoView({ block: "nearest" });
      return true;
    }
    const currentColumn = boardColumns.find(({ id }) => shown[id].some((s) => s.id === cursor))?.id;
    if (!currentColumn) {
      const firstId = boardColumns.flatMap(({ id }) => shown[id])[0]?.id ?? null;
      setCursor(firstId);
      if (firstId) setBoardFocusSignal((n) => n + 1);
      return true;
    }
    const row = shown[currentColumn].findIndex((s) => s.id === cursor);
    if (dRow) {
      const nextId = shown[currentColumn][Math.max(0, Math.min(shown[currentColumn].length - 1, row + dRow))]?.id ?? null;
      setCursor(nextId);
      if (nextId) setBoardFocusSignal((n) => n + 1);
    } else {
      for (let i = boardColumns.findIndex(({ id }) => id === currentColumn) + dColumn; i >= 0 && i < boardColumns.length; i += dColumn) {
        const next = shown[boardColumns[i].id];
        if (next.length) {
          setCursor(next[Math.min(row, next.length - 1)].id);
          setBoardFocusSignal((n) => n + 1);
          break;
        }
      }
    }
    return true;
  };
  useHotkey("down", () => move(0, 1));
  useHotkey("up", () => move(0, -1));
  useHotkey("right", () => move(1, 0));
  useHotkey("left", () => move(-1, 0));
  useHotkey("/", () => {
    if (overlayIsOpen()) return false;
    searchRef.current?.focus();
    return true;
  });
  useHotkey("enter", (event) => {
    // Native buttons (sort, view, links) retain Enter even with a row selected.
    if (overlayIsOpen() || focusIsElsewhere() || (event.target instanceof Element && event.target.closest("button, a"))) return false;
    const candidates: readonly { id: string }[] = preferences.view === "table" ? [...filtered, ...shownTickets] : boardCards;
    if (!cursor || !candidates.some((entry) => entry.id === cursor)) return false;
    openRow(cursor);
    return true;
  });

  const tabbableCardId = boardCards.some((s) => s.id === cursor) ? cursor : (boardCards[0]?.id ?? null);

  const total = localLive.length + remoteLive.length + (archivedShown ? sessions.filter((s) => s.archived && s.tabs.length).length : 0);
  const loading = !store.loaded || (preferences.view !== "table" && summaries.loading && total > 0);
  const counted = boardCards.length;

  const legacyOwners: OwnerFilter = {
    people: people.map((person) => ({ id: person.id, name: person.name, active: isActive(person) })),
    selected: preferences.owners, choose: (owners) => setPreferences({ ...preferences, owners }), saved: true,
  };
  const teamOwnerFilter = teamPresenceReady ? team.ownerFilter : null;
  const teamName = (status.state === "signed-in" && status.organizations?.find((org) => org.id === teamOrg)?.name) || "Organization";
  const automations = filters.automations ?? "hide";
  const archived = filters.archived ?? "hide";
  const clearFilters = () => {
    setFilters(NO_FILTERS);
    setPlace("all");
    setOnlyTickets(false);
    if (preferences.owners.length) setPreferences({ ...preferences, owners: [] });
    team.clearScope();
  };
  const without = <K extends "projects" | "harnesses" | "columns">(key: K, value: DashboardFilters[K][number]) => () => setFilters((f) => ({ ...f, [key]: (f[key] as string[]).filter((each) => each !== value) }));
  const ownerChip = (id: string, filter: OwnerFilter | null) => {
    const label = filter && ownerFilterText(filter);
    return label ? [{ id, label, onRemove: () => filter.choose([]) }] : [];
  };
  const inclusionChip = (kind: "automations" | "archived", value: Inclusion) => {
    const label = inclusionText(kind, value);
    return label ? [{ id: kind, label, onRemove: () => setFilters((f) => ({ ...f, [kind]: "hide" })) }] : [];
  };
  const chips = [
    ...(ticketsOnly ? [{ id: "tickets", label: "Only tickets", onRemove: () => setOnlyTickets(false) }] : []),
    ...filters.columns.map((id) => ({ id, label: COLUMNS.find((column) => column.id === id)!.label, onRemove: without("columns", id) })),
    ...filters.projects.map((path) => ({ id: path, label: path === QUICK_CHATS_FILTER ? QUICK_CHATS_LABEL : projectName(path), onRemove: without("projects", path) })),
    ...filters.harnesses.map((id) => ({ id, label: harnesses.find((each) => each.id === id)?.name ?? id, onRemove: without("harnesses", id) })),
    ...(team.view !== "everyone" ? [{ id: "view", label: TEAM_VIEWS.find(({ id }) => id === team.view)!.label, onRemove: () => team.chooseView("everyone") }] : []),
    ...ownerChip("owners", showLegacyPeople ? legacyOwners : null),
    ...ownerChip("team-owners", teamOwnerFilter),
    ...(place !== "all" ? [{ id: "place", label: placeLabel(place, machineById), onRemove: () => setPlace("all") }] : []),
    ...inclusionChip("automations", automations),
    ...inclusionChip("archived", archived),
  ];
  const several = (names: string[]) => (names.length === 0 ? "Any" : names.length === 1 ? names[0] : String(names.length));
  // Whose they are is a question only where there is somebody else, or where a choice from before still holds.
  const othersHere = people.some((person) => !person.you) || visibleIds.size > 0 || preferences.owners.length > 0;
  const needsCount = buckets.needs.length;
  const lead = !store.loaded ? null
    : [needsCount > 0 && `${needsCount} ${needsCount === 1 ? "needs" : "need"} you`, groups.working.length > 0 && `${groups.working.length} working`, groups.review.length > 0 && `${groups.review.length} ready to review`].filter(Boolean).join(", ")
      || (counted ? "Nothing is waiting for you." : null);
  const nothingYet = store.loaded && !everywhere.some((session) => session.tabs.length) && !tickets.inUse;
  const narrowed = !!query.trim() || chips.length > 0;

  const context: EntryContext = {
    projectName: (session) => (isCloudDashboardSession(session) || isMachineDashboardSession(session) ? session.projectName : sessionProjectName(session, store.projects.find((project) => project.path === session.projectPath))),
    machineOf: (session) => (isMachineDashboardSession(session) ? machineById.get(session.machineId) ?? null : null),
    summaryOf: summaries.get,
    ticketPlace: (view) => ticketPlaceName(view.ticket.place),
    ticketMachine: (view) => ticketMachine(view.ticket.place),
    onOpen: ({ ticket, session }) => (ticket ? openTicket(ticket) : openCard(session)),
    onDismiss: (view) => dismissTicket(view.ticket.id),
  };

  const filterMenu = (
    <FilterMenu count={chips.length} onClear={clearFilters}>
      {tickets.inUse && <FilterCheck checked={onlyTickets} onChange={() => setOnlyTickets((on) => !on)}>Only tickets</FilterCheck>}
      <FilterGroup label="Status" value={several(filters.columns.map((id) => COLUMNS.find((column) => column.id === id)!.label))}>
        {COLUMNS.map((c) => <FilterCheck key={c.id} checked={filters.columns.includes(c.id)} onChange={() => setFilters((f) => ({ ...f, columns: toggleFilter(f.columns, c.id) }))}>{c.label}</FilterCheck>)}
      </FilterGroup>
      <FilterGroup label="Project" value={several(filters.projects.map((path) => (path === QUICK_CHATS_FILTER ? QUICK_CHATS_LABEL : projectName(path))))}>
        {[...(hasQuickChats ? [[QUICK_CHATS_FILTER, QUICK_CHATS_LABEL]] : []), ...store.projects.map((p) => [p.path, p.name]), ...cloudProjects].map(([key, name]) => (
          <FilterCheck key={key} checked={filters.projects.includes(key)} onChange={() => setFilters((f) => ({ ...f, projects: toggleFilter(f.projects, key) }))}><span className="truncate">{name}</span></FilterCheck>
        ))}
      </FilterGroup>
      <FilterGroup label="Agent" value={several(filters.harnesses.map((id) => harnesses.find((each) => each.id === id)?.name ?? id))}>
        {harnesses.map((h) => (
          <FilterCheck key={h.id} checked={filters.harnesses.includes(h.id)} onChange={() => setFilters((f) => ({ ...f, harnesses: toggleFilter(f.harnesses, h.id) }))}><AgentMark id={h.id} decorative brand /><span className="truncate">{h.name}</span></FilterCheck>
        ))}
      </FilterGroup>
      {othersHere && (
        <FilterGroup label="People" wide value={several([...(team.view !== "everyone" ? [TEAM_VIEWS.find(({ id }) => id === team.view)!.label] : []), ...[showLegacyPeople ? legacyOwners : null, teamOwnerFilter].flatMap((filter) => (filter && ownerFilterText(filter)) || [])])}>
          <TeamViewItems view={team.view} views={team.views} onChoose={team.chooseView} />
          {showLegacyPeople && people.length > 0 && <><DropdownMenuSeparator /><OwnerItems filter={legacyOwners} title="Whose session" /></>}
          {teamOwnerFilter && <><DropdownMenuSeparator /><OwnerItems filter={teamOwnerFilter} title={mixedReadiness ? `Whose session in ${teamName}` : "Whose session"} /></>}
        </FilterGroup>
      )}
      {/* Where sessions run (PRO-346): only once a machine is paired. */}
      {hasPairedMachines && (
        <FilterGroup label="Where" value={place === "all" ? "Any" : placeLabel(place, machineById)} wide>
          <PlaceItem label="All machines" icon={<Monitor />} count={placeCounts.get("all") ?? 0} selected={place === "all"} onSelect={() => setPlace("all")} />
          <DropdownMenuSeparator />
          <PlaceItem label={ThisComputer} icon={<Laptop />} count={placeCounts.get("local") ?? 0} selected={place === "local"} onSelect={() => setPlace("local")} />
          {pairedMachines.map((machine) => {
            const key = machineSectionKey(machine.machineId);
            return <PlaceItem key={key} label={machine.name} icon={<MachineIcon machine={machine} />} count={placeCounts.get(key) ?? 0} selected={place === key} onSelect={() => setPlace(key)}
              mark={<MachineStateMark state={machineStates[machine.machineId] ?? { state: "idle" }} />} />;
          })}
          {hasCloud && <PlaceItem label="Cloud" icon={<Cloud />} count={placeCounts.get("cloud") ?? 0} selected={place === "cloud"} onSelect={() => setPlace("cloud")} />}
        </FilterGroup>
      )}
      <InclusionFilter kind="automations" value={automations} onChange={(value) => setFilters((f) => ({ ...f, automations: value }))} />
      <InclusionFilter kind="archived" value={archived} onChange={(value) => setFilters((f) => ({ ...f, archived: value }))} />
    </FilterMenu>
  );

  const card = ({ ticket, session: s }: BoardEntry, column: DashboardState, index: number) => {
    const id = ticket?.id ?? s!.id;
    const frame = { focused: cursor === id, tabbable: tabbableCardId === id, focusSignal: boardFocusSignal, onFocus: () => setCursor(id) };
    if (ticket) return (
      <TicketCard key={id} {...frame} view={ticket} placeName={ticketPlaceName(ticket.ticket.place)} machine={ticketMachine(ticket.ticket.place)} now={now}
        otherPlaces={[...new Set(ticket.ticket.others.filter((run) => ticketPlaceName(run.place) !== ticketPlaceName(ticket.ticket.place)).map((run) => ticketPlaceName(run.place)))]}
        onDismiss={() => dismissTicket(ticket.ticket.id)} onOpen={() => openTicket(ticket)} />
    );
    if (isMachineDashboardSession(s)) return <MachineAgentCard key={id} {...frame} session={s} machine={machineById.get(s.machineId) ?? null} column={column} agentName={agentName(s)} onOpen={() => openCard(s)} />;
    if (isCloudDashboardSession(s)) return <CloudAgentCard key={id} {...frame} session={s} column={column} agentName={agentName(s)} onOpen={() => openCard(s)} />;
    return <AgentCard key={id} {...frame} session={s} summary={summaries.get(s.id)} column={column} project={store.projects.find((p) => p.path === s.projectPath)} agentName={agentName(s)} answers={index < ANSWERS_ON_BOARD} />;
  };

  const list = preferences.view === "list";
  return (
    <TeamArtifactsFrame>
    {/* The same scroll container for every view: when it stopped being one as the view changed, WebKit left the new board or table at its smallest height. */}
    <div ref={listRef} data-testid="overview" className="@container/page flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto scrollbar-gutter-stable scrollbar-thin">
      <div className={cn("mx-auto flex w-full shrink-0 flex-col gap-4 px-4 pt-6 min-[900px]:px-6 @min-[640px]/page:pt-8 [@media(max-height:560px)]:gap-2 [@media(max-height:560px)]:pt-3!", list ? "max-w-4xl" : "max-w-none")}>
        <PageHeader title="Overview" lead={lead} actions={<><MultiOrgPresenceFaces orgIds={[...visibleIds]} />{showLegacyPeople && <ActiveNow people={people} />}</>} />
        {!nothingYet && (
          <Toolbar searchRef={searchRef} search={query} onSearch={setQuery} searchLabel="Search sessions" placeholder="Search sessions" filters={chips} onClear={clearFilters}>
            <Segmented aria-label="Show as" value={preferences.view} onChange={(view) => setPreferences({ ...preferences, view })} options={[{ value: "list", label: "List" }, { value: "board", label: "Board" }, { value: "table", label: "Table" }]} />
            {preferences.view === "table" && !ticketsOnly && <TableOptions preferences={preferences} sort={sort} columns={columns} onChange={setPreferences} />}
            {filterMenu}
          </Toolbar>
        )}
        {team.viewUnknown && <Notice action={<Button size="sm" variant="secondary" onClick={() => team.chooseView("everyone")}>Show everyone</Button>}>Some sessions may be missing: {team.view === "active" ? "who is active" : "whose they are"} cannot be read right now.</Notice>}
        {tickets.inUse && <TicketDay views={allTickets.views.filter(({ ticket }) => ticket.column !== "done" || ticket.endedAt === null || ticket.endedAt >= startOfDay(now))} unread={tickets.unread} hidden={hiddenOrganizations} placeName={ticketPlaceName} now={now}>
          {ticketsOnly && (allTickets.earlier > 0 || earlierDays) && <Button variant="link" size="xs" className="px-0" aria-pressed={earlierDays} onClick={() => setEarlierDays((on) => !on)}>{earlierDays ? "Only today" : `${allTickets.earlier} from earlier days`}</Button>}
        </TicketDay>}
        {hiddenWorkingAutomations && !ticketsOnly && archived !== "only" && (
          <p className="text-support text-muted-foreground">An automation is working too, and is hidden. <Button variant="link" size="xs" className="h-auto px-0" onClick={() => setFilters((f) => ({ ...f, automations: "show" }))}>Show automations</Button></p>
        )}
      </div>
      {preferences.view === "table" && !nothingYet ? (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col pt-3 @min-[640px]/page:px-4">
          {ticketsOnly
            ? <TicketTable navigationRef={tableNavigation} rows={ticketRows} selectedId={cursor} onFocus={setCursor} onOpen={openRow} placeName={ticketPlaceName} machineOf={ticketMachine} now={now} />
            : <SessionTable navigationRef={tableNavigation} containerRef={tableRef} rows={tableRows} hiddenColumns={preferences.hiddenColumns} sort={sort} where={showWhere} compact={preferences.compact}
              onSort={(column) => setPreferences({ ...preferences, sort: nextDashboardSort(sort, column) })}
              selectedId={cursor} onFocus={setCursor} onOpen={openRow} loading={loading} />}
        </div>
      ) : counted === 0 ? (
        loading ? <div role="status" aria-label="Loading sessions" className="mx-auto mt-6 flex w-full max-w-4xl flex-col gap-2 px-4 min-[900px]:px-6"><AgentCardSkeleton /><AgentCardSkeleton /></div>
          : nothingYet || !narrowed ? (
            <Blank icon={LayoutList} title={nothingYet ? "No sessions yet" : "Nothing to show"} action={<Button variant="accent" onClick={() => openNewSession()}>New session</Button>}>
              Every session you start is here, from every project. The ones that need you come first.
            </Blank>
          ) : <Blank title="No sessions match" action={<Button variant="secondary" onClick={() => { setQuery(""); clearFilters(); }}>Show all sessions</Button>}>Nothing fits this search and these filters.</Blank>
      ) : list ? (
        <div className="mx-auto w-full max-w-4xl px-4 pt-6 pb-16 min-[900px]:px-6"><OverviewList groups={groups} context={context} narrowed={narrowed} /></div>
      ) : (
        <div className="min-h-0 min-w-0 flex-1 overflow-y-auto scrollbar-thin px-4 pt-2 pb-2 min-[900px]:px-6 @min-[860px]/page:overflow-x-auto @min-[860px]/page:overflow-y-hidden" data-testid="overview-board">
          <div className="flex flex-col gap-5 @min-[860px]/page:h-full @min-[860px]/page:flex-row @min-[860px]/page:gap-4">
            {boardColumns.map((c) => (
              <BoardColumn key={c.id} id={c.id} label={c.label} count={buckets[c.id].length}>
                {shown[c.id].map((entry, index) => card(entry, c.id, index))}
                {c.id === "done" && buckets.done.length > shown.done.length && (
                  <Button variant="ghost" size="sm" className="w-full shrink-0" onClick={() => setLimits({ done: (limits.done ?? DONE_PAGE) + DONE_PAGE })}>
                    Show {Math.min(DONE_PAGE, buckets.done.length - shown.done.length)} more
                  </Button>
                )}
              </BoardColumn>
            ))}
          </div>
        </div>
      )}
    </div>
    </TeamArtifactsFrame>
  );
}

/** How many of a column's cards read their open request and offer its answers: what fits a tall screen. */
const ANSWERS_ON_BOARD = 8;

const TEAM_PANEL_KEY = "terminalx.overview.teamPanel.v1";

/**
 * The overview with its Team panel (PRO-158, 13.17): the organization's
 * artifacts beside the sessions, and an opened artifact in place of them
 * (13.32) with its history in the panel (13.33). Only for an organization
 * the server has team artifacts ready for.
 */
function TeamArtifactsFrame({ children }: { children: ReactNode }) {
  const { status } = useAccount();
  const privacy = useDataPrivacy();
  const orgId = privacy.enabled ? null : teamArtifactOrg(status);
  const opened = useOpenTeamArtifact();
  const open = opened && opened.orgId === orgId ? opened : null;
  const [shown, setShown] = useState(() => { try { return localStorage.getItem(TEAM_PANEL_KEY) !== "hidden"; } catch { return true; } });
  const [history, setHistory] = useState(false);
  const show = (next: boolean) => {
    setShown(next);
    try { localStorage.setItem(TEAM_PANEL_KEY, next ? "shown" : "hidden"); } catch { /* kept for this window */ }
  };
  if (!orgId) return <>{children}</>;
  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      {open ? <ArtifactViewer key={open.id} open={open} history={history} onHistory={setHistory} /> : children}
      {open && history ? <ArtifactHistory key={open.id} open={open} onClose={() => setHistory(false)} />
        : shown ? <div className="hidden min-[1100px]:flex"><TeamPanel orgId={orgId} selectedId={open?.id ?? null} onCollapse={() => show(false)} /></div>
        : (
          <div className="hidden min-[1100px]:flex"><TeamPanelShowStrip onShow={() => show(true)} /></div>
        )}
    </div>
  );
}

function startOfDay(now: Date): number {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
}

/** A workspace's reported last activity as the table's time, or null when it reports none. */
function cloudLastActive(at: number | null | undefined): string | null {
  return at == null || !Number.isFinite(new Date(at).getTime()) ? null : new Date(at).toISOString();
}

/** The All machines button's label: the choice, by name. */
function placeLabel(place: Place, machines: ReadonlyMap<string, { name: string }>): string {
  if (place === "all") return "All machines";
  if (place === "local") return ThisComputer;
  if (place === "cloud") return "Cloud";
  return machines.get(place.slice("machine:".length))?.name ?? "All machines";
}

/** One choice in the All machines menu: icon, name, state mark for a machine, and its session count. */
function PlaceItem({ label, icon, mark, count, selected, onSelect }: { label: string; icon: ReactNode; mark?: ReactNode; count: number; selected: boolean; onSelect: () => void }) {
  return (
    <DropdownMenuItem onSelect={onSelect} aria-current={selected || undefined} data-place-count={count}>
      {icon}
      <span className="min-w-0 truncate">{label}</span>
      {mark}
      <span className="ml-auto flex items-center gap-1.5 text-support text-faint tabular-nums">
        {count}
        <Check aria-hidden className={cn("size-3.5", !selected && "invisible")} />
      </span>
    </DropdownMenuItem>
  );
}

/**
 * A card menu, filter menu, dialog, or image viewer takes the arrows, slash,
 * and Enter for its own navigation while it is open, so the cursor stands
 * still and the chord falls through to the active overlay.
 */
function overlayIsOpen(): boolean {
  if (typeof document === "undefined") return false;
  return !!document.querySelector('[role="menu"][data-state="open"]') || hasEscapeOverlay();
}
