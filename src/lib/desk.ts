import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { deskQueue, deskWords, type DeskEntry, type DeskKind, type DeskWords } from "@terminalx/portable/desk";
import { tabNeedsPerson } from "@terminalx/portable/goesOn";
import { asideFamilies, readAside } from "@terminalx/portable/setAside";
import { sessionStatus, type SessionStatusInput } from "@terminalx/portable/sessionStatus";
import { overviewTickets, ticketSessions, type TicketView } from "@/components/dashboard/overviewTickets";
import { readyToReview, type OverviewSession } from "@/components/dashboard/sessionFacts";
import { useAccount, type AccountState } from "@/lib/account";
import { questionKey, useNeedsYou, useNeedsYouError } from "@/lib/botItems";
import { useBotStore } from "@/lib/bots";
import { useCloudCatalog, type CloudCatalogState } from "@/lib/cloudCatalog";
import { dashboardOrgs, isCloudDashboardSession, useCloudDashboard } from "@/lib/cloudDashboard";
import { getCollab, subscribeCollab } from "@/lib/cloudCollab";
import { bucketSessions, filterSessions, NO_FILTERS, type DashboardSession } from "@/lib/dashboard";
import { publishDesk, subscribeDeskRetry } from "@/lib/deskState";
import { useExperimentalSettings } from "@/lib/experimentalSettings";
import { useIssuePipelines, usePipelinesRead, useSessionPipelines, withPipelines } from "@/lib/issuePipeline";
import { useMachineCatalog, type MachineCatalogState } from "@/lib/machineCatalog";
import { isMachineDisconnected, useMachineConnections } from "@/lib/machineConnections";
import { isMachineDashboardSession, useMachineDashboard } from "@/lib/machineDashboard";
import { pieceSettled, useRunsByLead, useRunsRead, waitsForReset } from "@/lib/orchestration";
import { visibleDashboardSessions } from "@/lib/organizationSessions";
import { useOrganizationVisibility } from "@/lib/organizationVisibility";
import { thisComputer } from "@/lib/platform";
import { cloudAccessBlocked } from "@/lib/remoteWaits";
import { familyNeeds, pieceOf, runSpend, type Need } from "@/lib/runFamily";
import { useRowStatesRead, useSessionRowFacts } from "@/lib/sessionRowStatus";
import { useSessionStore } from "@/lib/sessions";
import { useNowAt } from "@/lib/useSetAside";
import { useTicketsAtAGlance, type TicketsState } from "@/lib/tickets";
import type { NeedsYou, NeedsYouEntry } from "@/types/botItems";
import type { Bot } from "@/types/bots";
import type { IssuePipeline } from "@/types/issuePipeline";
import type { MachineConnectionState, PairedMachine } from "@/types/machines";
import type { Run } from "@/types/orchestration";
import type { SessionEntry } from "@/types/session";
import { cloudWorkspaceKey } from "@/types/target";

/**
 * The front desk: everything that waits for this person, from every place, as one queue, and the finished work that
 * wants a decision. Which sessions need somebody is `sessionColumn`'s word, the same the Overview and the sidebar go
 * by; a run's own needs are `familyNeeds`'; a bot's are the app's one `needsYou` answer. Here they are only brought
 * together, and `deskQueue` says which comes first.
 *
 * No conversation is read for this. What a chat asks, in its own words, is read by the row that shows it.
 */

export type DeskThing = DeskEntry & (
  | { source: "chat"; session: OverviewSession }
  | { source: "ticket"; view: TicketView<OverviewSession> }
  | { source: "bot"; bot: Bot; entry: NeedsYouEntry }
  | { source: "run"; run: Run; lead: SessionEntry; need: Need; more: number }
);

export interface ReadyThing {
  id: string;
  session: OverviewSession | null;
  view: TicketView<OverviewSession> | null;
  at: number;
}

export interface DeskSources {
  sessions: readonly OverviewSession[];
  tickets: TicketsState["cards"];
  bots: readonly Bot[];
  needs: NeedsYou | null;
  runs: Readonly<Record<string, Run | null>>;
  pipelines: readonly IssuePipeline[];
  /** The chats the sidebar's list leaves out until later (`useSetAside`). One that wants its person is never among them. */
  aside?: ReadonlySet<string>;
  /** Whether to classify and sort finished work (`ready`). Skip when Home is not open. */
  withReady?: boolean;
  now: Date;
}

export interface Desk {
  things: DeskThing[];
  ready: ReadyThing[];
  working: number;
}

const time = (value: string | null | undefined): number | null => {
  const at = value ? Date.parse(value) : NaN;
  return Number.isNaN(at) ? null : at;
};

/** The number of a session's open pull request, as far as this window knows. */
export function openPrOf(session: OverviewSession): number | null {
  const pr = (session.rowStatus as SessionStatusInput | null | undefined)?.branchStatus?.pr;
  if (pr?.state === "OPEN") return pr.number;
  return session.pipeline?.pr?.state === "open" ? session.pipeline.pr.number : null;
}

const KIND: Record<string, DeskKind> = { needs_permission: "allow", needs_answer: "answer", review_plan: "plan", setup_failed: "stopped" };

const waits = (session: OverviewSession) => session.tabs.some((tab) => tabNeedsPerson(tab));

/** Its Autopilot run is through: what is left is the merge, which is a decision on finished work and not a question. */
const onlyToMerge = (session: OverviewSession) => !waits(session) && session.pipeline?.group === "needs" && session.pipeline.headline.tone === "add";

function kindOf(session: OverviewSession, stop: IssuePipeline | undefined): DeskKind {
  if (!waits(session)) return stop?.reason?.kind === "planApproval" ? "plan" : "stopped";
  if (isCloudDashboardSession(session) && session.tabs.some((tab) => tab.failure)) return "stopped";
  return KIND[sessionStatus((session.rowStatus ?? session) as SessionStatusInput).id] ?? "answer";
}

/** When the waiting began, as near as anybody wrote it down. */
function sinceOf(session: OverviewSession, stop: IssuePipeline | undefined): number | null {
  const tab = session.tabs.find((candidate) => tabNeedsPerson(candidate)) as { modified?: string; lastMessageAt?: string | null } | undefined;
  if (!tab) return time(stop?.modified) ?? time(session.modified);
  return time(tab.modified) ?? time(tab.lastMessageAt) ?? time(session.modified);
}

/** The pieces that cannot begin before `id` is done, however far down. */
function heldBy(run: Pick<Run, "pieces">, id: string): number {
  const held = new Set<string>();
  const next = [id];
  for (let at = next.pop(); at !== undefined; at = next.pop()) {
    for (const piece of run.pieces) if (!held.has(piece.id) && piece.id !== id && piece.dependsOn.includes(at) && !pieceSettled(piece)) { held.add(piece.id); next.push(piece.id); }
  }
  return held.size;
}

/** A run that is over asks for nobody, whatever its pieces say. */
const OVER = new Set(["done", "stopped", "failed"]);

function runThings(runs: DeskSources["runs"], sessions: readonly OverviewSession[], asking: ReadonlySet<string>): DeskThing[] {
  const local = new Map(sessions.filter((session): session is SessionEntry => !isCloudDashboardSession(session) && !isMachineDashboardSession(session)).map((session) => [session.id, session]));
  const quiet = sessionStatus({ tabs: [] });
  return Object.values(runs).flatMap((run): DeskThing[] => {
    const lead = run && local.get(run.lead.sessionId);
    if (!run || !lead || lead.archived || OVER.has(run.state)) return [];
    // The sessions of the run are in the queue themselves: only what the run as a whole waits for is asked for here.
    const needs = familyNeeds({ lead, leadStatus: quiet, run, workers: [], statusOf: () => quiet, spend: runSpend(run, local) })
      // A piece whose agent asks is told by that agent's own question.
      .filter((need) => !asking.has(run.pieces.find((piece) => piece.id === need.piece)?.worker?.sessionId ?? ""));
    const paused = run.state === "needsYou" && !waitsForReset(run);
    const first: Need | undefined = paused ? { kind: "attention", sessionId: lead.id, text: run.pause?.message ?? run.reason ?? "The run is paused" } : needs[0];
    if (!first) return [];
    const plan = run.state === "awaitingApproval";
    const open = run.pieces.filter((piece) => !pieceSettled(piece)).length;
    const blocked = needs.flatMap((need) => run.pieces.find((piece) => piece.id === need.piece) ?? []);
    const others = needs.filter((need) => need.piece && need !== first).length;
    return [{
      id: `run:${run.id}`,
      source: "run", run, lead, need: first, more: paused ? 0 : others,
      kind: plan ? "plan" : "stopped",
      about: [`run:${run.id}`],
      holds: plan || paused ? Math.max(1, open) : Math.max(1, ...blocked.map((piece) => 1 + heldBy(run, piece.id))),
      since: time(run.modified),
    }];
  });
}

function botThings(needs: NeedsYou | null, bots: readonly Bot[]): DeskThing[] {
  return (needs?.entries ?? []).flatMap((entry): DeskThing[] => {
    const bot = bots.find((candidate) => candidate.id === entry.botId);
    if (!bot) return [];
    const at = { source: "bot" as const, bot, entry, holds: 1, since: time(entry.at) };
    if (entry.kind !== "item") return [{ ...at, id: `bot:${bot.id}:${entry.requestId}`, kind: entry.kind === "permission" ? "allow" : "answer", about: [`session:${entry.sessionId}`] }];
    const { question } = entry.item;
    // Approving a run through its bot is approving that run: the plan is not asked about a second time.
    const run = question?.run && question.purpose ? [`run:${question.run}`] : [];
    return [{ ...at, id: `bot:${bot.id}#${entry.item.number}:${question ? questionKey(question) : ""}`, kind: question?.purpose === "startRun" ? "plan" : "answer", about: [`bot:${bot.id}#${entry.item.number}`, ...run] }];
  });
}

/** What can be decided at once first, then what is under way, then what is broken, then what nobody has looked at yet. */
const READY_RANK: Record<string, number> = { ready_to_merge: 0, open_pr: 1, checks_running: 2, in_merge_queue: 2, draft: 2, checks_failing: 1, merge_conflict: 1 };
const readyRank = ({ session, view }: ReadyThing) => (view || (session && onlyToMerge(session)) ? 0 : READY_RANK[sessionStatus((session!.rowStatus ?? session!) as SessionStatusInput).id] ?? 3);

/** Every source put together. Pure. */
export function buildDesk({ sessions, tickets, bots, needs, runs, pipelines, aside, withReady = true, now }: DeskSources): Desk {
  const listed = filterSessions(sessions as (OverviewSession & DashboardSession)[], { query: "", filters: NO_FILTERS, projectName: () => "" }) as OverviewSession[];
  const { views, folded } = overviewTickets(tickets, listed as (OverviewSession & DashboardSession)[], { now, lookedAt: null });
  const buckets = bucketSessions(listed as (OverviewSession & DashboardSession)[]) as Record<"needs" | "working" | "done", OverviewSession[]>;
  // Somebody else's to answer: this person may only look at it, so it does not wait for them.
  const theirs = (session: OverviewSession) => isCloudDashboardSession(session) && !!cloudAccessBlocked(session);
  const mine = buckets.needs.filter((session) => !theirs(session));
  const stops = new Map([...pipelines].sort((a, b) => a.modified.localeCompare(b.modified)).map((pipeline) => [pipeline.author.sessionId, pipeline]));
  const allRuns = Object.values(runs).filter((run): run is Run => !!run && !OVER.has(run.state));
  const chat = (session: OverviewSession): DeskThing => {
    const run = allRuns.find((candidate) => pieceOf(candidate, session.id));
    const piece = pieceOf(run, session.id);
    const stop = stops.get(session.id);
    return { id: session.id, source: "chat", session, kind: kindOf(session, stop), about: [`session:${session.id}`], holds: run && piece ? 1 + heldBy(run, piece.id) : 1, since: sinceOf(session, stop) };
  };
  const mergeable = (view: TicketView<OverviewSession>) => view.column === "needs" && !view.asking && view.headline.tone === "add";
  const byId = new Map(listed.map((session) => [session.id, session]));
  // Nor does its ticket, where only such a chat asks and the run itself wants nothing.
  const askedOfThem = (view: TicketView<OverviewSession>) => {
    const asking = view.asking && view.ticket.column !== "needs" ? view.ticket.sessions.flatMap((id) => byId.get(id) ?? []).filter(waits) : [];
    return asking.length > 0 && asking.every(theirs);
  };
  const asked = views.filter((view) => view.column === "needs" && !mergeable(view) && !askedOfThem(view)).map((view): DeskThing => ({
    id: view.id, source: "ticket", view, kind: "stopped", holds: 1,
    about: [view.id, ...ticketSessions(view.ticket).map((id) => `session:${id}`)],
    since: view.ticket.endedAt ?? view.ticket.asOf,
  }));
  const things = deskQueue<DeskThing>([
    // In the order of who says most about a thing: the chat that asks, its ticket, a stop with no ticket, the bot, the run.
    ...mine.filter(waits).map(chat),
    ...asked,
    ...mine.filter((session) => !waits(session) && !onlyToMerge(session)).map(chat),
    ...botThings(needs, bots),
    // Also a run that an automation started: its plan waits for a person, whatever began it.
    ...runThings(runs, sessions, new Set(mine.filter(waits).map((session) => session.id))),
  ]);
  const at = now.getTime();
  const merges = withReady ? views.filter(mergeable) : [];
  const taken = withReady ? new Set(merges.flatMap((view) => ticketSessions(view.ticket))) : null;
  const ready = withReady ? [
    ...merges.map((view): ReadyThing => ({ id: view.id, view, session: view.session, at: view.at })),
    ...mine.filter((session) => onlyToMerge(session) && !taken!.has(session.id)).map((session): ReadyThing => ({ id: session.id, view: null, session, at: time(session.modified) ?? 0 })),
    // Work that was put aside is looked at later. What waits for an answer above is not asked about here: that comes back by itself.
    ...buckets.done.filter((session) => !folded.has(session.id) && !aside?.has(session.id) && readyToReview(session as OverviewSession & DashboardSession, at)).map((session): ReadyThing => ({ id: session.id, view: null, session, at: time(session.lastMessageAt ?? session.modified) ?? 0 })),
  ].map((entry) => ({ entry, rank: readyRank(entry) })).sort((a, b) => a.rank - b.rank || b.entry.at - a.entry.at || (a.entry.id < b.entry.id ? -1 : 1)).map(({ entry }) => entry) : [];
  const working = buckets.working.filter((session) => !folded.has(session.id)).length + views.filter((view) => view.column === "working").length;
  return { things, ready, working };
}

/** One place that is asked what waits there, and how that went. */
export interface DeskSourceState { name: string; state: "asking" | "read" | "failed" | "off" }

/**
 * Whether a paired machine tells of its sessions now. What it said last may be hours old, and connected is not yet
 * told. One that is offline is most often simply switched off, and one may be disconnected on purpose: neither is a failure.
 */
function machineState(state: MachineConnectionState | undefined, told: boolean, letGo: boolean): DeskSourceState["state"] {
  if (state?.state === "direct" || state?.state === "relay") return told ? "read" : "asking";
  if (letGo || state?.state === "offline") return "off";
  return !state || state.state === "connecting" ? "asking" : "failed";
}

/** How the account stands: who is signed in decides which clouds there are to ask. */
export function accountSource({ ready, status }: Pick<AccountState, "ready" | "status">): DeskSourceState["state"] {
  if (!ready) return "asking";
  if (status.state === "signed-out") return status.sessionUnreadable || status.lastError ? "failed" : "read";
  // Signed in with its organizations unknown: there may be VMs nobody here has heard of.
  return status.organizations ? "read" : status.lastError ? "failed" : "asking";
}

export function deskSources({ loaded, branches, account, switches, machineList, pipelines, runs, bots, orgs, catalog, machines, machineStates, machineCatalog, tickets }: {
  loaded: boolean;
  /** Whether the pull requests and the changes of the chats here are known: one with an open one is listed for it alone. */
  branches: DeskSourceState["state"];
  account: DeskSourceState["state"];
  /** Whether runs and bots are on is known. */
  switches: DeskSourceState["state"];
  /** The list of paired machines. */
  machineList: DeskSourceState["state"];
  pipelines: DeskSourceState["state"];
  /** Null while runs, or bots, are switched off: then there are none to ask about. */
  runs: DeskSourceState["state"] | null;
  bots: DeskSourceState["state"] | null;
  orgs: readonly { id: string; name: string }[];
  catalog: Pick<CloudCatalogState, "orgs">;
  machines: readonly PairedMachine[];
  machineStates: Readonly<Record<string, MachineConnectionState>>;
  machineCatalog: MachineCatalogState["machines"];
  tickets: TicketsState["unread"];
}): DeskSourceState[] {
  const sources: DeskSourceState[] = [
    { name: `the chats on ${thisComputer}`, state: loaded ? "read" : "asking" },
    { name: `the branches on ${thisComputer}`, state: branches },
    { name: `Autopilot on ${thisComputer}`, state: pipelines },
    { name: "your account", state: account },
    { name: "the runs and the bots", state: switches },
    { name: "the list of machines", state: machineList },
    ...(runs ? [{ name: "the runs", state: runs }] : []),
    ...(bots ? [{ name: "the bots", state: bots }] : []),
    ...orgs.map(({ id, name }): DeskSourceState => {
      const org = catalog.orgs[id];
      return { name: `${name}’s cloud VMs`, state: org?.error ? "failed" : org?.source === "live" ? "read" : "asking" };
    }),
    ...machines.map((machine): DeskSourceState => ({ name: machine.name, state: machineState(machineStates[machine.machineId], machineCatalog[machine.machineId]?.source === "live", isMachineDisconnected(machine.machineId)) })),
  ];
  for (const { place, why } of tickets) {
    // A machine that is away was named above.
    if (why === "away") continue;
    const name = place.kind === "here" ? `the automations on ${thisComputer}`
      : place.kind === "machine" ? machines.find((machine) => machine.machineId === place.id)?.name : orgs.find((org) => org.id === place.id)?.name;
    // An organization that this account does not have any more is not named.
    if (name) sources.push({ name: place.kind === "here" ? name : `${name}’s automations`, state: why === "asking" ? "asking" : "failed" });
  }
  return sources;
}

/** How long a source may take before Home says that it did not answer, instead of still looking. */
export const ASKED_LONG_ENOUGH_MS = 20_000;

export interface FrontDesk extends Desk {
  words: DeskWords;
  /** Something is still being read for the first time. */
  loading: boolean;
  unread: string[];
  /** The computers that are offline, or that this person disconnected. */
  off: string[];
  /** There has never been anything here to speak of: no session, no machine, no organization. */
  blank: boolean;
}

const NO_ASIDE: ReadonlySet<string> = new Set();

/** Reads every source and keeps `deskState` in step with them. Once in a window, while a consumer needs it. */
export function DeskKeeper({ withReady = true }: { withReady?: boolean } = {}) {
  const desk = useDeskNow(withReady);
  // Before the page is painted: nobody sees a row that was settled with its buttons for one more frame.
  useLayoutEffect(() => publishDesk(desk), [desk]);
  useLayoutEffect(() => () => publishDesk(null), []);
  return null;
}

function useDeskNow(withReady: boolean): FrontDesk {
  const store = useSessionStore();
  const account = useAccount();
  const { status } = account;
  const catalog = useCloudCatalog();
  const cloud = useCloudDashboard();
  const machineSessions = useMachineDashboard();
  const { machines, states, ready: machinesReady, error: machinesError } = useMachineConnections();
  const machineCatalog = useMachineCatalog();
  const { visibleIds } = useOrganizationVisibility();
  // Never register archived sessions for live row-status polling; they never appear on Home or in the queue.
  const activeLocal = useMemo(() => store.sessions.filter((session) => !session.archived), [store.sessions]);
  const facts = useSessionRowFacts(activeLocal);
  const rowStates = useRowStatesRead();
  const branches = activeLocal.length ? rowStates : "read";
  const pipelines = useIssuePipelines();
  const summaries = useSessionPipelines();
  // Compute set-aside inline from the already-fetched facts and pipelines instead of subscribing twice.
  const families = useMemo(() => (withReady ? asideFamilies(activeLocal, (session) => session.parent?.sessionId) : []), [withReady, activeLocal]);
  const asideNow = useNowAt(useMemo(() => families.flatMap(({ lead }) => (lead.setAside?.until ? [Date.parse(lead.setAside.until)] : [])), [families]));
  const aside = useMemo(() => {
    if (!withReady || !families.length || rowStates === "failed") return NO_ASIDE;
    return readAside(families, asideNow, (session) => facts[session.id] ?? session.rowStatus, (session) => summaries.get(session.id)).aside;
  }, [withReady, families, asideNow, facts, summaries, rowStates]);
  const pipelinesRead = usePipelinesRead();
  const experimental = useExperimentalSettings();
  const orchestrating = experimental?.orchestratorRuns === true;
  const runs = useRunsByLead(orchestrating);
  const runsRead = useRunsRead();
  const botsOn = experimental?.bots === true;
  const { bots } = useBotStore();
  const needs = useNeedsYou();
  const needsError = useNeedsYouError();
  const tickets = useTicketsAtAGlance();
  // The time moves on by itself: work that is a week old leaves, and the day's tickets change at midnight.
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 5 * 60_000);
    return () => window.clearInterval(timer);
  }, []);

  const sessions = useMemo<OverviewSession[]>(() => [
    ...withPipelines(activeLocal.map((session) => (facts[session.id] ? { ...session, rowStatus: facts[session.id] } : session)), summaries),
    // The same rule as the Overview: what needs somebody is shown of every organization, also of one that the sidebar hides.
    ...visibleDashboardSessions(withPipelines(cloud, summaries), visibleIds),
    ...withPipelines(machineSessions, summaries),
  ] as OverviewSession[], [activeLocal, facts, summaries, cloud, visibleIds, machineSessions]);
  // Who may answer in a VM is said by the catalog and, while it is connected, by the VM itself. `cloudAccessBlocked`
  // reads both, so that a role that changes moves a chat in or out of the queue.
  const vms = JSON.stringify([...new Set(cloud.filter((session) => session.tabs.some((tab) => tabNeedsPerson(tab))).map((session) => cloudWorkspaceKey(session.orgId, session.workspaceId)))]);
  const [roles, setRoles] = useState("");
  useEffect(() => {
    const keys = JSON.parse(vms) as string[];
    // Who types and who looks on changes all the time there: only this person's own access is of interest.
    const read = () => setRoles(JSON.stringify(keys.map((key) => { const { you, lastYou } = getCollab(key); return [you, lastYou]; })));
    read();
    return subscribeCollab(keys, read);
  }, [vms]);
  const desk = useMemo(() => buildDesk({ sessions, tickets: tickets.cards, bots: botsOn ? bots : [], needs: botsOn ? needs : null, runs, pipelines, aside, withReady, now }), [sessions, tickets.cards, bots, botsOn, needs, runs, pipelines, aside, withReady, now, catalog, roles]);

  const sources = useMemo(() => deskSources({
    loaded: store.loaded, branches, account: accountSource(account), switches: experimental ? "read" : "asking", machineList: machinesError ? "failed" : machinesReady ? "read" : "asking", pipelines: pipelinesRead, runs: orchestrating ? runsRead : null,
    bots: !botsOn ? null : needsError || needs?.counts.some((count) => count.error) ? "failed" : needs ? "read" : "asking",
    orgs: dashboardOrgs(status), catalog, machines, machineStates: states, machineCatalog: machineCatalog.machines, tickets: tickets.unread,
  }), [store.loaded, branches, account, experimental, machinesError, machinesReady, pipelinesRead, orchestrating, runsRead, botsOn, needsError, needs, status, catalog, machines, states, machineCatalog, tickets.unread]);
  const asking = JSON.stringify([...new Set(sources.filter((source) => source.state === "asking").map((source) => source.name))]);
  // Which of them have been asked for too long: they count as not read, so the page does not look for ever.
  const [slow, setSlow] = useState<string | null>(null);
  const [retryTick, setRetryTick] = useState(0);
  useEffect(() => subscribeDeskRetry(() => { setSlow(null); setRetryTick((count) => count + 1); }), []);
  useEffect(() => {
    if (asking === "[]") return;
    const timer = window.setTimeout(() => setSlow(asking), ASKED_LONG_ENOUGH_MS);
    return () => window.clearTimeout(timer);
  }, [asking, retryTick]);

  return useMemo(() => {
    const late = new Set<string>(slow === asking ? JSON.parse(slow) as string[] : []);
    const unread = [...new Set(sources.filter((source) => source.state === "failed" || late.has(source.name)).map((source) => source.name))];
    const off = sources.filter((source) => source.state === "off").map((source) => source.name);
    const loading = sources.some((source) => source.state === "asking" && !late.has(source.name));
    return {
      ...desk, loading, unread, off,
      words: deskWords({ needs: desk.things.map((thing) => thing.kind), ready: desk.ready.length, loading, unread, off }),
      blank: store.loaded && sessions.length === 0 && machines.length === 0 && !desk.things.length && !unread.length,
    };
  }, [desk, sources, slow, asking, store.loaded, sessions.length, machines.length]);
}
