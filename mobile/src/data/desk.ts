import { isUnread, sessionColumn, type SessionActivityInput } from "@terminalx/portable/dashboard";
import { deskQueue, type DeskEntry, type DeskKind } from "@terminalx/portable/desk";
import { pipelineGroup, pipelineListHeadline, needsPerson } from "@terminalx/portable/pipelineSummary";
import { sessionStatus } from "@terminalx/portable/sessionStatus";
import type { CatalogSnapshot } from "../cloud/catalog";
import type { CloudTicket, OrgTickets } from "../state/cloud-tickets";
import type { ConnectionStage } from "../transport/connection";
import { questionKey, type Bot, type BotsOverview, type NeedsYouEntry } from "./bots";
import { nextRunOut, rowFacts, tabAsks } from "./goes-on";
import type { SessionSummary } from "./host-api";
import type { SanitizedRun } from "./phase3-types";
import { chatRows, type ChatRow } from "./session-list";

/**
 * The phone's front desk: what waits for this person and the finished work that wants a decision, from every place
 * this phone knows of. It answers what the desktop's Home answers (`src/lib/desk.ts`): which sessions need somebody
 * is `sessionColumn`'s word, and `deskQueue` and `deskWords` put them in order and say how many. Two places that hold
 * the same facts therefore say the same count in the same order.
 */

export type ReadState = "asking" | "read" | "failed";
/**
 * How a place answered. `off`: a computer that said itself that TerminalX quit there, which is no failure.
 * `unasked`: another computer of this phone, which is not asked while the phone is on one.
 */
export type PlaceState = ReadState | "off" | "unasked";

/** What a computer tells beside its sessions: its bots' needs and its runs. Null for a kind it does not have, or did not tell. */
export interface HostExtras { bots: BotsOverview | null; runs: readonly SanitizedRun[] | null; botsState: ReadState; runsState: ReadState; /** This phone may answer there, and not only look. */ drives: boolean }
/** For a computer that offers neither: there is nothing more to ask it. */
export const NO_EXTRAS: HostExtras = { bots: null, runs: null, botsState: "read", runsState: "read", drives: false };

export interface DeskHost {
  id: string;
  name: string;
  /** Whether its sessions are known as they are now. What it said last may be hours old. */
  state: PlaceState;
  sessions: readonly SessionSummary[];
  extras: HostExtras;
}

const isAway = ({ state }: DeskHost) => state === "failed" || state === "off" || state === "unasked";

/** Whether a computer tells of its sessions now. `listed`: its list was read on this connection. */
export function hostReadState(stage: ConnectionStage, listed: boolean): ReadState {
  if (stage === "connected") return listed ? "read" : "asking";
  return stage === "connecting" || stage === "reconnecting" ? "asking" : "failed";
}

interface At {
  hostId: string | null;
  /** The computer or organization it is on. */
  place: string;
  /** That place is not connected: this is what it said last. */
  away: boolean;
  title: string;
  /** What is asked, where it is not a request the row reads for itself. */
  words: string;
  detail: string | null;
}

export type DeskThing = DeskEntry & At & (
  | { source: "chat"; hostId: string; row: ChatRow }
  | { source: "bot"; hostId: string; bot: Bot; entry: NeedsYouEntry; drives: boolean }
  | { source: "run"; hostId: string; run: SanitizedRun }
  | { source: "cloud"; orgId: string; workspaceId: string }
  | { source: "ticket"; orgId: string; automationId: string }
);

export type FactTone = "good" | "bad" | "running" | "warn" | "plain";
export interface Fact { id: string; text: string; tone: FactTone }
interface ReadyAt { id: string; place: string; away: boolean; title: string; time: number; facts: Fact[] }
export type ReadyThing = ReadyAt & (
  | { source: "chat"; hostId: string; row: ChatRow }
  | { source: "ticket"; hostId: null; orgId: string; automationId: string }
);

/** What waits in a cloud VM, as the list of VMs tells it. No VM is asked or woken for it. */
export interface CloudWait { orgId: string; workspaceId: string; place: string; title: string; words: string; approval: boolean; time: number }

export interface Desk { things: DeskThing[]; ready: ReadyThing[]; working: number }

const time = (value: string | null | undefined): number | null => {
  const at = value ? Date.parse(value) : NaN;
  return Number.isFinite(at) ? at : null;
};

/** A session's summary as the shared rules read it. An older computer does not say whether anything was sent: then it was. */
function activityOf(session: SessionSummary): SessionActivityInput {
  return {
    tabs: session.tabs,
    hasMessages: (session.rowStatus?.started ?? undefined) !== false,
    rowStatus: session.rowStatus ? rowFacts(session) as SessionActivityInput["rowStatus"] : undefined,
    pipeline: session.pipeline ? { group: pipelineGroup(session.pipeline) } : null,
  };
}

const statusOf = (session: SessionSummary) => sessionStatus(rowFacts(session));
/** Whether a chat of it waits for somebody: not one that goes on by itself, nor one whose turn failed. */
const waits = (session: SessionSummary) => session.tabs.some((tab) => tabAsks(tab) === "needs");
/** Its Autopilot run is through: what is left is the merge, which is a decision on finished work and not a question. */
const onlyToMerge = (session: SessionSummary) => !waits(session) && session.pipeline?.state === "readyToMerge";

const KIND: Record<string, DeskKind> = { needs_permission: "allow", needs_answer: "answer", review_plan: "plan", setup_failed: "stopped" };

function kindOf(session: SessionSummary): DeskKind {
  if (!waits(session)) return session.pipeline?.reason?.kind === "planApproval" ? "plan" : "stopped";
  return KIND[statusOf(session).id] ?? "answer";
}

/**
 * What a session wants of this person, or null: the one rule for the desk and for the Live Activity, so that both
 * count the same. A run that is through and only waits for its merge is finished work, not a question.
 */
export function sessionNeed(session: SessionSummary): DeskKind | null {
  return session.archived || onlyToMerge(session) || sessionColumn(activityOf(session)) !== "needs" ? null : kindOf(session);
}
export const sessionWorks = (session: SessionSummary) => !session.archived && !onlyToMerge(session) && sessionColumn(activityOf(session)) === "working";
/** Why it waits, where that is not a request with words of its own. */
export function needWords(session: SessionSummary, rowWords: string): string {
  if (waits(session)) return statusOf(session).id === "setup_failed" ? "The agent could not start" : rowWords;
  return session.pipeline?.note?.trim() || rowWords;
}

/**
 * The row of a chat that waits, on the tab that waits. A row's own tab is the most urgent one the list shows, and
 * the list leaves a team's workers out: a worker's question is still asked in the worker's tab.
 */
function onWaitingTab(row: ChatRow): ChatRow {
  const { session } = row;
  const asks = session.tabs.filter((tab) => tabAsks(tab) === "needs");
  if (asks.some((tab) => tab.id === row.tabId)) return row;
  const [tab] = asks;
  return tab ? { ...row, tabId: tab.id } : row;
}

const settledPiece = (piece: { state: string }) => piece.state === "done" || piece.state === "skipped";

/** The pieces that cannot begin before `id` is done, however far down. The desktop counts them the same way. */
function heldBy(run: Pick<SanitizedRun, "pieces">, id: string): number {
  const held = new Set<string>();
  const next = [id];
  for (let at = next.pop(); at !== undefined; at = next.pop()) {
    for (const piece of run.pieces) if (!held.has(piece.id) && piece.id !== id && piece.dependsOn.includes(at) && !settledPiece(piece)) { held.add(piece.id); next.push(piece.id); }
  }
  return held.size;
}

/** A run that is over asks for nobody, whatever its pieces say. */
const OVER = new Set(["done", "stopped", "failed"]);
const pieces = (count: number) => `${count} ${count === 1 ? "piece" : "pieces"}`;
const dollars = (value: number) => `$${value.toFixed(2)}`;

function runThings(host: DeskHost, rows: readonly ChatRow[]): DeskThing[] {
  const byId = new Map(rows.map((row) => [row.session.id, row]));
  const asking = new Set(rows.filter((row) => waits(row.session)).map((row) => row.session.id));
  return (host.extras.runs ?? []).flatMap((run): DeskThing[] => {
    const lead = byId.get(run.lead.sessionId);
    if (!lead || OVER.has(run.state)) return [];
    const plan = run.state === "awaitingApproval";
    // Paused on its own points of a usage window, it goes on by itself.
    const paused = run.state === "needsYou" && !(run.pause?.byItself && run.pause.resumeAt);
    const cap = typeof run.budget.dollars === "number" ? run.budget.dollars : null;
    const over = !plan && cap !== null && typeof run.costUsd === "number" && run.costUsd > cap;
    const blocked = run.pieces.filter((piece) => piece.state === "blocked" && !piece.toLead
      // A piece whose agent asks is told by that agent's own question.
      && !asking.has(piece.worker?.sessionId ?? ""));
    if (!plan && !paused && !over && !blocked.length) return [];
    const open = run.pieces.filter((piece) => !settledPiece(piece)).length;
    const first = blocked[0];
    const words = plan ? `Approve the plan: ${run.goal}`
      : paused ? run.pause?.message ?? run.reason ?? "The run is paused"
        : over ? `Over budget: ${dollars(run.costUsd!)} of ${dollars(cap!)}`
          : `${first!.title}: ${first!.note ?? "blocked"}`;
    const more = blocked.length - (paused || over || plan ? 0 : 1);
    return [{
      id: `host:${host.id}:run:${run.id}`, source: "run", hostId: host.id, run, place: host.name, away: isAway(host), title: lead.title, words,
      detail: plan ? [pieces(run.pieces.length), run.limits && `${run.limits.workers} ${run.limits.workers === 1 ? "agent" : "agents"} at once`, cap !== null && `at most ${dollars(cap)}`].filter(Boolean).join(", ")
        : more > 0 && !paused ? `And ${more} more ${more === 1 ? "piece" : "pieces"} of this run` : null,
      kind: plan ? "plan" : "stopped",
      about: [`host:${host.id}:run:${run.id}`],
      holds: plan || paused ? Math.max(1, open) : Math.max(1, ...blocked.map((piece) => 1 + heldBy(run, piece.id))),
      since: time(run.modified),
    }];
  });
}

function botThings(host: DeskHost): DeskThing[] {
  const overview = host.extras.bots;
  return (overview?.needsYou.entries ?? []).flatMap((entry): DeskThing[] => {
    const bot = overview!.bots.bots.find((candidate) => candidate.id === entry.botId);
    if (!bot) return [];
    const at = { source: "bot" as const, hostId: host.id, place: host.name, away: isAway(host), drives: host.extras.drives, bot, entry, holds: 1, since: time(entry.at), detail: null };
    if (entry.kind !== "item") {
      const words = entry.kind === "permission" ? entry.what : entry.questions[0]?.question ?? `${bot.name} asks a question`;
      return [{ ...at, id: `host:${host.id}:bot:${bot.id}:${entry.requestId}`, title: bot.name, words, kind: entry.kind === "permission" ? "allow" : "answer", about: [`host:${host.id}:session:${entry.sessionId}`] }];
    }
    const { question } = entry.item;
    // Approving a run through its bot is approving that run: the plan is not asked about a second time.
    const run = question?.run && question.purpose ? [`host:${host.id}:run:${question.run}`] : [];
    return [{
      ...at, id: `host:${host.id}:bot:${bot.id}#${entry.item.number}:${question ? questionKey(question) : ""}`, title: `${bot.name} · #${entry.item.number}`, words: question?.text ?? entry.item.title,
      detail: question && question.text !== entry.item.title ? entry.item.title : null,
      kind: question?.purpose === "startRun" ? "plan" : "answer", about: [`host:${host.id}:bot:${bot.id}#${entry.item.number}`, ...run],
    }];
  });
}

/** How long a finished session stays with what is ready to review, as on the desktop (`readyToReview`). */
const REVIEW_FOR_MS = 7 * 24 * 60 * 60_000;
/** Work that only a person moves on, however old it is. */
const OPEN_WORK = new Set(["merge_conflict", "checks_failing", "in_merge_queue", "draft", "checks_running", "ready_to_merge", "open_pr"]);
const OWN_WORK = new Set(["uncommitted", "local_only"]);

function readyToReview(session: SessionSummary, now: number): boolean {
  // The desktop's lists leave a finished automation out as well: it is a chore that is done, not work to look at.
  if (session.automation || sessionColumn(activityOf(session)) !== "done") return false;
  const { id } = statusOf(session);
  if (OPEN_WORK.has(id)) return true;
  if (id === "merged" || session.pipeline?.state === "merged") return false;
  return now - (time(session.modified) ?? 0) < REVIEW_FOR_MS && (isUnread(activityOf(session)) || OWN_WORK.has(id));
}

/** What can be decided at once first, then what is under way, then what nobody has looked at yet. */
const READY_RANK: Record<string, number> = { ready_to_merge: 0, open_pr: 1, checks_failing: 1, merge_conflict: 1, checks_running: 2, in_merge_queue: 2, draft: 2 };
const readyRank = (thing: ReadyThing) => (thing.source === "ticket" || onlyToMerge(thing.row.session) ? 0 : READY_RANK[statusOf(thing.row.session).id] ?? 3);

/**
 * What the computer knows of finished work, each a few words. Only what it holds is said: a pull request that was
 * read for another branch, or was not read, says nothing here. What only the agent claims is not a fact.
 */
export function readyFacts(session: SessionSummary): Fact[] {
  const facts: Fact[] = [];
  if (statusOf(session).id === "turn_failed") facts.push({ id: "failed", text: "Last turn failed", tone: "bad" });
  const known = session.rowStatus?.branchStatus;
  const pr = known?.checked && known.branch === session.rowStatus?.branch && known.pr?.state === "OPEN" ? known.pr : null;
  if (session.pipeline && needsPerson(session.pipeline)) facts.push({ id: "pipeline", text: pipelineListHeadline(session.pipeline).label, tone: "good" });
  if (pr) {
    facts.push({ id: "pr", text: `${pr.draft ? "Draft pull request" : "Pull request"} #${pr.number}`, tone: "plain" });
    const checks: Record<string, Fact> = {
      SUCCESS: { id: "checks", text: "Checks passed", tone: "good" },
      FAILURE: { id: "checks", text: "Checks failed", tone: "bad" }, ERROR: { id: "checks", text: "Checks failed", tone: "bad" },
      PENDING: { id: "checks", text: "Checks running", tone: "running" }, EXPECTED: { id: "checks", text: "Checks running", tone: "running" },
    };
    const said = checks[pr.checks ?? ""];
    if (said) facts.push(said);
    if (pr.mergeable === "CONFLICTING") facts.push({ id: "conflict", text: "Conflicts with its base", tone: "bad" });
    if (pr.inMergeQueue) facts.push({ id: "queue", text: "In the merge queue", tone: "running" });
    // The checks ran on the pull request's commit. Commits that are only on the computer were not part of that.
    if (known?.headMatches === false) facts.push({ id: "head", text: "Differs from the branch on the computer", tone: "warn" });
  } else if (session.pipeline?.pr) facts.push({ id: "pr", text: `Pull request #${session.pipeline.pr.number}`, tone: "plain" });
  const work = session.rowStatus?.work;
  if (work === "uncommitted") facts.push({ id: "work", text: "Changes not committed", tone: "warn" });
  else if (work === "committed" && !pr && !session.pipeline?.pr) facts.push({ id: "work", text: "Commits with no pull request", tone: "plain" });
  return facts;
}

/** A ticket that is worked on in the cloud, where it is known from the server's list alone. */
function ticketAt({ orgId, automationId, card }: CloudTicket, place: string) {
  const title = card.issue ? `${card.issue.identifier} ${card.issue.title}`.trim() : "A ticket";
  return { source: "ticket" as const, orgId, automationId, hostId: null, id: card.id, place, away: false, title };
}

/**
 * The rows of each list of sessions. The desk is put together again for the time, a bot or a run, and the list is the
 * same then. When a session is set aside, the entry remains valid until the soonest `setAside.until` expires,
 * or a chat of it has run out of its time to go on by itself.
 */
const rowsByList = new WeakMap<readonly SessionSummary[], { rows: ChatRow[]; expiresAt: number }>();
function rowsOf(sessions: readonly SessionSummary[], now: number): ChatRow[] {
  const known = rowsByList.get(sessions);
  if (known && now < known.expiresAt) return known.rows;
  const rows = chatRows([...sessions], "", now).filter((row) => !row.archived);
  let expiresAt = nextRunOut(sessions, now) ?? Infinity;
  for (const session of sessions) {
    const until = session.setAside?.until ? Date.parse(session.setAside.until) : NaN;
    if (!Number.isNaN(until) && until > now && until < expiresAt) expiresAt = until;
  }
  rowsByList.set(sessions, { rows, expiresAt });
  return rows;
}

/** Every place put together. Pure. */
export function buildDesk({ hosts, cloud = [], tickets = [], cloudWorking = 0, now }: { hosts: readonly DeskHost[]; cloud?: readonly CloudWait[]; tickets?: readonly (CloudTicket & { place: string })[]; cloudWorking?: number; now: number }): Desk {
  const chats: DeskThing[] = [];
  const stopped: DeskThing[] = [];
  const bots: DeskThing[] = [];
  const runs: DeskThing[] = [];
  const ready: ReadyThing[] = [];
  let working = cloudWorking;
  for (const host of hosts) {
    const away = isAway(host);
    const rows = rowsOf(host.sessions, now);
    const live = (host.extras.runs ?? []).filter((run) => !OVER.has(run.state));
    for (const row of rows) {
      const { session } = row;
      if (sessionWorks(session)) working += 1;
      // Put aside, its finished work is not offered again before its time. One that waits is never aside (`isSetAside`).
      if (row.aside) continue;
      if (onlyToMerge(session) || readyToReview(session, now)) { ready.push({ id: `host:${host.id}:session:${session.id}`, source: "chat", hostId: host.id, place: host.name, away, title: row.title, time: row.time, row, facts: readyFacts(session) }); continue; }
      const kind = sessionNeed(session);
      if (!kind) continue;
      const at = onWaitingTab(row);
      const tab = session.tabs.find((candidate) => candidate.id === at.tabId);
      const piece = live.flatMap((run) => run.pieces.filter((candidate) => candidate.worker?.sessionId === session.id).map((candidate) => ({ run, candidate })))[0];
      (waits(session) ? chats : stopped).push({
        id: `host:${host.id}:session:${session.id}`, source: "chat", hostId: host.id, place: host.name, away, row: at, title: row.title, kind,
        words: needWords(session, row.status.words),
        detail: null,
        about: [`host:${host.id}:session:${session.id}`],
        holds: piece ? 1 + heldBy(piece.run, piece.candidate.id) : 1,
        since: (waits(session) ? time(tab?.modified) : null) ?? time(session.modified),
      });
    }
    bots.push(...botThings(host));
    runs.push(...runThings(host, rows));
  }
  const asked: DeskThing[] = [];
  /** The VMs whose ticket asks already, in better words than the count of approvals in the VM. */
  const told = new Set<string>();
  for (const ticket of tickets) {
    const { card } = ticket;
    const at = ticketAt(ticket, ticket.place);
    // Through and only to merge: a decision on finished work, not a question.
    if (card.headline.tone === "add") {
      ready.push({ ...at, time: card.startedAt ?? card.takenAt ?? 0, facts: [{ id: "ticket", text: card.headline.label, tone: "good" }, ...(card.pr ? [{ id: "pr", text: `Pull request #${card.pr.number}`, tone: "plain" as const }] : [])] });
      continue;
    }
    // Two tickets may be worked on in one VM: each asks for itself, and the VM is not what they have in common here.
    if (ticket.workspaceId) told.add(ticket.workspaceId);
    asked.push({ ...at, words: card.note ?? card.headline.label, detail: null, kind: "stopped", about: [card.id], holds: 1, since: card.endedAt ?? card.startedAt ?? card.takenAt });
  }
  const vms = cloud.filter((item) => !told.has(item.workspaceId)).map((item): DeskThing => ({
    id: `cloud:${item.workspaceId}`, source: "cloud", hostId: null, orgId: item.orgId, workspaceId: item.workspaceId, place: item.place, away: false, title: item.title, words: item.words, detail: null,
    kind: item.approval ? "allow" : "stopped", about: [`cloud:${item.workspaceId}`], holds: 1, since: item.time || null,
  }));
  return {
    // In the order of who says most about a thing: the chat that asks, a stop, the ticket, its VM, the bot, the run.
    things: deskQueue<DeskThing>([...chats, ...stopped, ...asked, ...vms, ...bots, ...runs]),
    ready: ready.sort((a, b) => readyRank(a) - readyRank(b) || b.time - a.time || (a.id < b.id ? -1 : 1)),
    working,
  };
}

/** One place that is asked what waits there, and how that went. */
export interface DeskSource { name: string; state: PlaceState }

/**
 * Everything the phone would have to have read before it may say that nothing waits. A computer it is not connected to
 * is one of them, also where it was never tried: the phone does not know what waits there.
 */
export function deskSources({ hosts, cloud, tickets = {}, untold = [] }: {
  hosts: readonly DeskHost[];
  cloud: Pick<CatalogSnapshot, "organizations" | "error" | "loading" | "saved" | "refreshedAt"> | "asking" | null;
  tickets?: Readonly<Record<string, OrgTickets>>;
  /** VMs that run and have not said lately whether anything waits in them. */
  untold?: readonly string[];
}): DeskSource[] {
  const sources = hosts.flatMap((host): DeskSource[] => [
    { name: host.name, state: host.state },
    // Of a computer that is away its bots and runs are not known either: it is named once.
    ...(host.state === "read" ? [{ name: `the bots on ${host.name}`, state: host.extras.botsState }, { name: `the runs on ${host.name}`, state: host.extras.runsState }] : []),
  ]);
  if (cloud === null) return sources;
  if (cloud === "asking" || (!cloud.organizations.length && !cloud.error && cloud.refreshedAt === null)) return [...sources, { name: "your cloud VMs", state: "asking" }];
  if (cloud.error) return [...sources, { name: "your cloud VMs", state: "failed" }];
  return [...sources, ...cloud.organizations.map((org): DeskSource => ({
    name: `${org.organization.name}’s cloud VMs`,
    state: org.error ? "failed" : org.pending || org.loaded === false ? "asking" : "read",
  })), ...cloud.organizations.flatMap((org): DeskSource[] => {
    const read = tickets[org.organization.orgId];
    return read ? [{ name: `${org.organization.name}’s automations`, state: read.state }] : [];
  }), ...untold.map((name): DeskSource => ({ name, state: "failed" }))];
}
