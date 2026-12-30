import { needsPerson, pipelineGroup, pipelineListHeadline, type PipelineFacts, type PipelineHeadline } from "./pipelineSummary";
import { plainWords, ticketEndText, ticketPhase, ticketRun, ticketUse, ticketWhy, type TicketSpend } from "./ticketRuns";

/**
 * One ticket as a card, wherever it is worked on: on this computer, on a
 * paired one or in the cloud. The desktop's Overview and the phone file it by
 * the same rule.
 *
 * A card is made from the ticket's run and not from its session: a cloud
 * workspace is archived after the merge, and then there is no session left to
 * show. What a run's state means is decided where it always was, for a
 * computer in `pipelineSummary` and for the cloud in `ticketRuns`; here it is
 * only given a column.
 *
 * A state this build does not know is shown in its own words among those at
 * work. It is never called done, and it asks for nobody.
 */

export type TicketColumn = "needs" | "working" | "notStarted" | "done";

export interface TicketPlace {
  kind: "here" | "machine" | "cloud";
  /** The machine's or the organization's id; one of each kind has its own. */
  id: string;
}

export interface TicketIssue {
  /** "#7", "ENG-7". */
  identifier: string;
  title: string;
  url: string | null;
}

export interface TicketCard {
  /** The ticket's own, the same for every run on it and in every place. */
  key: string;
  /** The run's, unlike any other card's. */
  id: string;
  place: TicketPlace;
  /** Null where the server named no ticket. */
  issue: TicketIssue | null;
  column: TicketColumn;
  headline: PipelineHeadline;
  /** What it is doing, waiting for or stopped on, in a sentence. */
  note: string | null;
  pr: { number: number; url: string | null } | null;
  /** Null while it is not merged, and where nobody said who did it: a cloud run does not. */
  mergedBy: "terminalx" | "person" | null;
  /**
   * It ended without a merge and nobody goes on with it: no person stopped it
   * or closed its pull request. It asks for somebody until it is settled
   * (`settle`), though its run is over.
   */
  unfinished: boolean;
  /** Epoch milliseconds, all three. `takenAt` orders the runs of one ticket. */
  takenAt: number | null;
  startedAt: number | null;
  /** Null while it goes on, and where the end cannot be read. */
  endedAt: number | null;
  /** When its place last said this, where the place cannot be asked now; null while what it says is current. */
  asOf: number | null;
  /** "Awake 21 min · $0.0052", for a cloud run that has used something. */
  use: string | null;
  /** The sessions the card stands for, as the lists of sessions name them. */
  sessions: string[];
  /** Other runs on the same ticket, the newest first. */
  others: TicketCard[];
}

/** A run of an automation on a computer, as far as a card needs it. */
export interface ComputerRun {
  runId: string;
  status: string;
  issue?: { identifier: string; title: string; url: string } | null;
  scheduledFor?: string | null;
  startedAt?: string | null;
  endedAt?: string | null;
  sessionId?: string | null;
  error?: string | null;
  ticketNote?: string | null;
  /** The Autopilot run that carries its ticket on, until that comes out. */
  awaitsPipeline?: string | null;
}

/** An Autopilot run on a computer. Of one that is away only its id, state and time may be known. */
export interface ComputerPipeline extends PipelineFacts {
  id: string;
  issue?: { identifier: string; title: string; url: string } | null;
  author?: { sessionId: string } | null;
  reviewer?: { sessionId: string } | null;
  pr?: { number: number; url: string } | null;
  merged?: { at: string; by: string } | null;
  created?: string;
  modified?: string;
}

/** A cloud run as the server wrote it; its fields are read by `ticketRun`. */
export interface CloudRun {
  id: string;
  state: string;
  category?: string | null;
  scheduledFor?: number | null;
  startedAt?: number | null;
  finishedAt?: number | null;
}

/** RFC 3339 as the runtime writes it. */
function timeOf(value: string | null | undefined): number | null {
  const time = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(time) ? time : null;
}

const millis = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null);

/**
 * The ticket behind an address, the same however the address is written: the
 * path up to the ticket's number, after which a tracker may put its title, and
 * which may be followed by a comment. Null for anything that is no web address.
 */
export function ticketKey(url: string | null | undefined): string | null {
  if (!url) return null;
  let at: URL;
  try {
    at = new URL(url);
  } catch {
    return null;
  }
  if (at.protocol !== "https:" && at.protocol !== "http:") return null;
  const path = at.pathname.replace(/\/+$/, "");
  const numbered = /^.*?\/issues?\/[^/]+/i.exec(path)?.[0] ?? path;
  return numbered ? `${at.host}${numbered}`.toLowerCase() : null;
}

const placeKey = ({ kind, id }: TicketPlace) => `${kind}:${id}`;

/** A pipeline whose work is over: merged, stopped, or its pull request closed. */
function pipelineOver(pipeline: PipelineFacts): boolean {
  return pipeline.state === "merged" || pipeline.state === "stopped" || (pipeline.state === "needsYou" && !needsPerson(pipeline));
}

const KNOWN_AT_WORK = ["working", "waiting"];

function pipelineColumn(pipeline: PipelineFacts): Pick<TicketCard, "column" | "headline"> {
  const group = pipelineGroup(pipeline);
  const headline = pipelineListHeadline(pipeline);
  if (group === "needs") return { column: "needs", headline };
  if (pipelineOver(pipeline)) return { column: "done", headline };
  return { column: "working", headline: KNOWN_AT_WORK.includes(pipeline.state) ? headline : { label: plainWords(pipeline.state), tone: "faint" } };
}

const RUN_ENDS: Record<string, PipelineHeadline> = {
  completed: { label: "Finished", tone: "faint" },
  cancelled: { label: "Stopped", tone: "faint" },
};
const RUN_FAILS: Record<string, { headline: PipelineHeadline; note: string }> = {
  failed: { headline: { label: "Failed", tone: "failed" }, note: "Its run failed and left no reason." },
  timedOut: { headline: { label: "Timed out", tone: "failed" }, note: "Its run took longer than it may." },
};
/** The runs that never took their ticket: nothing was worked on, so there is nothing to show. */
const NEVER_TAKEN = ["skippedPrecheck", "skippedMissed", "skippedUnavailable"];

/** A run that no pipeline is known for. */
function runColumn(run: ComputerRun): Pick<TicketCard, "column" | "headline"> {
  if (run.status === "pending") return { column: "notStarted", headline: { label: "Queued", tone: "faint" } };
  if (run.status === "running") return { column: "working", headline: { label: "Working", tone: "info" } };
  // Its first turn is over and the rest is Autopilot's, which this device has not heard from.
  if (run.status === "completed" && run.awaitsPipeline) return { column: "working", headline: { label: "On Autopilot", tone: "faint" } };
  if (Object.hasOwn(RUN_FAILS, run.status)) return { column: "needs", headline: RUN_FAILS[run.status]!.headline };
  const end = Object.hasOwn(RUN_ENDS, run.status) ? RUN_ENDS[run.status]! : null;
  return end ? { column: "done", headline: end } : { column: "working", headline: { label: plainWords(run.status), tone: "faint" } };
}

const MERGED_BY: Record<string, TicketCard["mergedBy"]> = { pipeline: "terminalx", person: "person", elsewhere: "person" };

function computerCard(place: TicketPlace, run: ComputerRun | null, pipeline: ComputerPipeline | null): TicketCard | null {
  const issue = pipeline?.issue ?? run?.issue;
  if (!issue) return null;
  // A run whose first turn goes on, or that failed in it, is not told by a pipeline that has nothing to carry yet.
  const carried = pipeline && !pipeline.standby ? pipeline : null;
  if (!carried && !run) return null;
  // One that waits for a commit has nothing of its first turn to carry on: that turn was all there was to do.
  const at = carried ? pipelineColumn(carried) : runColumn(pipeline?.standby ? { ...run!, awaitsPipeline: null } : run!);
  const merged = carried?.state === "merged" ? carried.merged : null;
  const fails = !carried && Object.hasOwn(RUN_FAILS, run!.status) ? RUN_FAILS[run!.status]! : null;
  const id = `${placeKey(place)}:${run?.runId ?? pipeline!.id}`;
  return {
    key: ticketKey(issue.url) ?? `${placeKey(place)}:${issue.identifier}`,
    id,
    place,
    issue: { identifier: issue.identifier, title: issue.title, url: issue.url || null },
    ...at,
    note: (carried ? carried.note : run!.error || run!.ticketNote || fails?.note) || null,
    pr: pipeline?.pr ? { number: pipeline.pr.number, url: pipeline.pr.url } : null,
    unfinished: fails !== null,
    mergedBy: merged && Object.hasOwn(MERGED_BY, merged.by) ? MERGED_BY[merged.by]! : null,
    takenAt: timeOf(run?.startedAt) ?? timeOf(run?.scheduledFor) ?? timeOf(pipeline?.created),
    startedAt: timeOf(run?.startedAt) ?? timeOf(carried?.created),
    endedAt: at.column !== "done" && !fails ? null : carried ? timeOf(merged?.at) ?? timeOf(carried.modified) : timeOf(run!.endedAt),
    asOf: null,
    use: null,
    sessions: [...new Set([run?.sessionId, pipeline?.author?.sessionId, pipeline?.reviewer?.sessionId].filter((each): each is string => !!each))],
    others: [],
  };
}

/**
 * The tickets of one computer. A run and the pipeline that carries its ticket
 * on are one card. A pipeline without a run is a ticket somebody started by
 * hand; one without a ticket is an ordinary chat's, and a run without one is
 * a schedule's: neither is here.
 */
export function computerTickets(place: TicketPlace, runs: readonly ComputerRun[], pipelines: readonly ComputerPipeline[]): TicketCard[] {
  const byId = new Map(pipelines.map((pipeline) => [pipeline.id, pipeline]));
  const newestFirst = [...pipelines].sort((a, b) => (timeOf(b.created) ?? 0) - (timeOf(a.created) ?? 0));
  const used = new Set<string>();
  const cards: (TicketCard | null)[] = [];
  for (const run of runs) {
    if (!run.issue || NEVER_TAKEN.includes(run.status)) continue;
    // A session may have worked on another ticket before: its pipeline must be this ticket's.
    const pipeline = (run.awaitsPipeline ? byId.get(run.awaitsPipeline) : undefined)
      ?? newestFirst.find((each) => !used.has(each.id) && !!run.sessionId && each.author?.sessionId === run.sessionId && !!each.issue && ticketKey(each.issue.url) === ticketKey(run.issue!.url) && each.issue.identifier === run.issue!.identifier)
      ?? null;
    if (pipeline) used.add(pipeline.id);
    cards.push(computerCard(place, run, pipeline));
  }
  for (const pipeline of pipelines) if (!used.has(pipeline.id)) cards.push(computerCard(place, null, pipeline));
  return cards.filter((card): card is TicketCard => card !== null);
}

/** A cloud run that broke off by itself; the other ends are a person's, or a merge. */
const CLOUD_FAILED = ["failed", "expired"];
const ENDED_BY_PERSON = ["stopped-by-user", "pull-request-closed"];

const CLOUD_TONES = { working: "info", waiting: "warning", success: "merged", neutral: "faint" } as const;

/**
 * A cloud run as a card, or null for one that no ticket started. `session` is
 * its session as this device names it, if there is one still.
 */
export function cloudTicket(place: TicketPlace, run: CloudRun, options: { session?: string | null; spend?: Pick<TicketSpend, "currency" | "mixed"> | null } = {}): TicketCard | null {
  const ticket = ticketRun(run);
  if (!ticket) return null;
  const phase = ticketPhase(ticket.phase);
  const asks = phase.tone === "waiting" || ticket.needs === "person";
  const unfinished = ticket.over && ticket.phase !== "merged" && CLOUD_FAILED.includes(run.state) && !ENDED_BY_PERSON.includes(run.category ?? "");
  const column: TicketColumn = unfinished ? "needs" : ticket.over ? "done" : asks ? "needs" : ticket.phase === "queued" ? "notStarted" : "working";
  const headline: PipelineHeadline = unfinished ? { label: "Failed", tone: "failed" } : ticket.over
    // The stored state ended it: a phase from before that, as "Ready to merge", is no longer true.
    ? ticket.phase === "merged" ? { label: phase.label, tone: "merged" } : { label: "Ended", tone: "faint" }
    : ticket.phase === "ready" ? { label: phase.label, tone: "add" }
    // It sleeps until somebody answers: the column says so, and so does the card.
    : asks ? { label: "Needs you", tone: "warning" }
    : { label: phase.label, tone: CLOUD_TONES[phase.tone] };
  const startedAt = millis(run.startedAt);
  return {
    key: ticketKey(ticket.ticket?.url) ?? `${placeKey(place)}:${run.id}`,
    id: `${placeKey(place)}:${run.id}`,
    place,
    issue: ticket.ticket && { identifier: `#${ticket.ticket.number}`, title: ticket.ticket.title, url: ticket.ticket.url },
    column,
    headline,
    note: ticketWhy(ticket) ?? (ticket.over && ticket.phase !== "merged" && run.category ? ticketEndText(run.category) : unfinished ? "Its run failed and left no reason." : null),
    pr: ticket.pr,
    unfinished,
    mergedBy: null,
    takenAt: millis(run.scheduledFor) ?? startedAt,
    startedAt,
    endedAt: ticket.over ? millis(run.finishedAt) : null,
    asOf: null,
    use: ticketUse(ticket, options.spend ?? null),
    sessions: options.session ? [options.session] : [],
    others: [],
  };
}

/** An unfinished ticket somebody has dealt with: it is over, and asks for nobody any more. */
export function settle(card: TicketCard): TicketCard {
  return card.unfinished ? { ...card, unfinished: false, column: "done" } : card;
}

/** A later run took the ticket up again, or it was merged after all. */
function overtaken(card: TicketCard, runs: readonly TicketCard[]): boolean {
  return runs.some((other) => other !== card && ((other.takenAt ?? 0) > (card.takenAt ?? 0) || (other.headline.tone === "merged" && (other.endedAt ?? 0) >= (card.endedAt ?? 0))));
}

const RANK: Record<TicketColumn, number> = { needs: 0, working: 1, notStarted: 2, done: 3 };

/** One that wants somebody first, then one at work, one that waits its turn, and one that is over; of two alike the newer, and of two that are over the one that ended last. */
function ahead(a: TicketCard, b: TicketCard): number {
  return RANK[a.column] - RANK[b.column] || (a.column === "done" ? (b.endedAt ?? 0) - (a.endedAt ?? 0) : 0) || (b.takenAt ?? 0) - (a.takenAt ?? 0);
}

/**
 * One card for each ticket. Of several runs on it the one that wants somebody
 * speaks for it, else the newest that goes on; the others hang below. One that
 * failed asks for nobody once a later run has the ticket. The same number in
 * two repositories is two tickets.
 */
export function oneCardEach(cards: readonly TicketCard[]): TicketCard[] {
  const byKey = new Map<string, TicketCard[]>();
  for (const card of cards) byKey.set(card.key, [...(byKey.get(card.key) ?? []), card]);
  return [...byKey.values()].map((runs) => {
    const [first, ...others] = runs.map((card) => (card.unfinished && overtaken(card, runs) ? settle(card) : card)).sort(ahead);
    return others.length ? { ...first!, others } : first!;
  });
}

/**
 * What belongs to today, and what ended before it. Today is the day of this
 * device, from its midnight. A ticket that is not over belongs to every day.
 * One whose end cannot be read is not said to have ended today.
 */
export function ticketsOfToday(cards: readonly TicketCard[], now: Date): { today: TicketCard[]; earlier: TicketCard[] } {
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const today: TicketCard[] = [];
  const earlier: TicketCard[] = [];
  for (const card of cards) (card.column !== "done" || (card.endedAt !== null && card.endedAt >= midnight) ? today : earlier).push(card);
  return { today, earlier };
}

/** The sessions these cards stand for, which a list that shows the cards leaves out. */
export function foldedSessions(cards: readonly TicketCard[]): Set<string> {
  return new Set(cards.flatMap((card) => [card, ...card.others]).flatMap((card) => card.sessions));
}
