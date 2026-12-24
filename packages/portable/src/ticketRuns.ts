// The runs that tickets start in the cloud, in the words every screen uses:
// the desktop's automation rows and the phone's show the same phase, the same
// reason for a wait and the same cost.
//
// The server is the only source of all of this, and a newer one may send
// values this build does not know. Such a value is shown as its own words, in
// a neutral tone, and never as an error or as something that needs a person.

/** The event of an automation that tickets start. */
export const TICKET_EVENT = "issueReady";

export type TicketTone = "working" | "waiting" | "success" | "neutral";

export interface TicketRun {
  /** Null where the server named no ticket. */
  ticket: { number: number; title: string; url: string | null } | null;
  phase: string | null;
  waitReason: string | null;
  needs: string | null;
  note: string | null;
  pr: { number: number; url: string | null } | null;
  /** Its machine is off although the phase says something else ("Needs you"): the phase is what a person must see. */
  vmAsleep: boolean;
  /** The run is over and its machine is not off yet: it still costs, so it is shown and can be stopped. */
  vmStillOn: boolean;
  awakeSeconds: number | null;
  costMicros: number | null;
  /** Events on the ticket that started nothing because this run has it. */
  skippedEvents: number;
  /** The run ended: nothing to stop, nothing to start. */
  over: boolean;
}

export interface TicketCounts {
  working: number;
  asleep: number;
  needsYou: number;
  queued: number;
}

export interface TicketSpend {
  currency: string;
  /** Both USD and EUR were spent and added up as they are: no one sign is true of the sum. */
  mixed: boolean;
  last24hMicros: number;
  monthMicros: number | null;
  /** This automation's own cap for any 24 hours; null: it has none. */
  dailyCapMicros: number | null;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);
const amount = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null);
const link = (value: unknown): string | null => (typeof value === "string" && value.startsWith("https://") ? value : null);

/** "moon-phase" and "moonPhase" → "Moon phase". */
export function plainWords(value: string): string {
  const words = value.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[-_\s]+/g, " ").trim().toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Why a run ended, for the reasons that only a ticket's run has; written to follow "Failed: ". */
export const TICKET_ENDS: Record<string, string> = {
  "stopped-by-user": "a person stopped it",
  "pull-request-closed": "its pull request was closed without a merge",
  "repository-not-connected": "a repository of its workspace is not connected through the GitHub App, and a ticket's VM gets no personal GitHub sign-in",
  "github-cli-missing": "its workspace has no GitHub CLI that can open a pull request, so the agent was not started",
};

/** The same as a sentence of its own; any other reason in plain words. */
export function ticketEndText(category: string): string {
  const words = Object.hasOwn(TICKET_ENDS, category) ? TICKET_ENDS[category]! : plainWords(category);
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}.`;
}

const PHASES: Record<string, { label: string; tone: TicketTone }> = {
  queued: { label: "Queued", tone: "neutral" },
  starting: { label: "Starting", tone: "working" },
  working: { label: "Working", tone: "working" },
  "waiting-checks": { label: "Waiting for checks", tone: "neutral" },
  // The usual rest of a run that waits: no cause for alarm, and no computer time.
  asleep: { label: "Asleep", tone: "neutral" },
  "needs-you": { label: "Needs you", tone: "waiting" },
  ready: { label: "Ready to merge", tone: "waiting" },
  merging: { label: "Merging", tone: "working" },
  merged: { label: "Merged", tone: "success" },
  ended: { label: "Ended", tone: "neutral" },
};

export function ticketPhase(phase: string | null): { label: string; tone: TicketTone } {
  if (phase === null) return { label: "Unknown", tone: "neutral" };
  return Object.hasOwn(PHASES, phase) ? PHASES[phase]! : { label: plainWords(phase), tone: "neutral" };
}

const OVER_PHASES = ["merged", "ended"];
/** The stored states that end a run, whatever its phase is called. */
const OVER_STATES = ["completed", "succeeded", "failed", "skipped", "canceled", "cancelled", "expired"];

/**
 * What a run says about its ticket, or null for a run no ticket started: a
 * schedule's, a pull request's, or any run of a server without ticket runs.
 */
export function ticketRun(run: object & { state: string }): TicketRun | null {
  const raw = run as Record<string, unknown>;
  const issue = isObject(raw.issue) ? raw.issue : null;
  const phase = text(raw.phase);
  if (!issue && !phase) return null;
  const number = issue ? amount(issue.number) : null;
  const pr = isObject(raw.pr) ? raw.pr : null;
  const prNumber = pr ? amount(pr.number) : null;
  const over = OVER_STATES.includes(run.state) || (phase !== null && OVER_PHASES.includes(phase));
  return {
    ticket: issue && number !== null ? { number, title: text(issue.title) ?? "", url: link(issue.url) } : null,
    phase,
    waitReason: text(raw.waitReason),
    needs: text(raw.needs),
    note: text(raw.note),
    pr: pr && prNumber !== null ? { number: prNumber, url: link(pr.url) } : null,
    vmAsleep: raw.awake === false && !over && !(phase !== null && ["asleep", "queued", "starting"].includes(phase)),
    vmStillOn: raw.awake === true && over,
    awakeSeconds: amount(raw.awakeSeconds),
    costMicros: amount(raw.costMicros),
    skippedEvents: amount(raw.skippedEvents) ?? 0,
    over,
  };
}

const WAITS: Record<string, string> = {
  parallel: "Waiting for a free place: as many VMs are at work as this automation may have at once.",
  "running-limit": "Waiting: the organization has as many workspaces running as it allows.",
  "daily-cap": "Waiting: this automation has started its number of tickets for 24 hours.",
  "spend-cap": "Waiting: a spending cap leaves no room for another VM.",
  "provisioning-paused": "Waiting: new cloud workspaces are paused for the organization.",
  paused: "The automation is paused.",
  "ticket-held": "Somebody else is working on this ticket.",
  "workspace-limit": "The organization has no room for another workspace. Archive some, or raise the limit in Compute settings.",
};

// Not "free": some providers charge for the disk of a stopped machine.
const ASLEEP = "Its VM is asleep, no machine time is counted.";

/** Why a run is not at work, in one or two sentences; null for one that is, or that is over. */
export function ticketWhy(run: TicketRun): string | null {
  // With `vmStillOn` the row says so beside the phase, and keeps this line for why the run ended.
  if (run.over) return run.note;
  // With `vmAsleep` the row says so beside the phase; after a question it would read as part of it.
  const asleep = run.phase === "asleep";
  const reason = (() => {
    if (run.waitReason) {
      // The note names the cap, and why it holds already before it is used up.
      if (run.waitReason === "spend-cap" && run.note) return `Waiting. ${run.note}`;
      // Not always somebody else: its own last run may still be switching off, which the note then says.
      if (run.waitReason === "ticket-held" && run.note) return run.note;
      const known = Object.hasOwn(WAITS, run.waitReason) ? WAITS[run.waitReason]! : `Waiting: ${plainWords(run.waitReason).toLowerCase()}.`;
      return run.note ? `${known} ${run.note}` : known;
    }
    if (run.needs === "checks" || run.phase === "waiting-checks") return "Waiting for GitHub's checks. It goes on by itself when they finish.";
    // Until the server has looked, and as long as GitHub does not answer it, there is no reason to give.
    if (run.phase === "queued") return run.note ?? "Not looked at yet, or GitHub has not answered. The server looks once a minute.";
    if (run.phase === "ready") return run.note ?? "Reviewed. The merge is yours.";
    if (run.needs === "person" || run.phase === "needs-you") return run.note ?? "It waits for your answer.";
    return run.note;
  })();
  if (!asleep) return reason;
  return reason ? `${reason} ${ASLEEP}` : ASLEEP;
}

/** A run worth looking at again: it is not over, or its machine is still on. */
export function ticketActive(run: TicketRun): boolean {
  return !run.over || run.vmStillOn;
}

/** Runs with those that wait for a person first and those that are over last; in the order they came otherwise. */
export function waitingFirst<T>(runs: readonly T[], ticketOf: (run: T) => TicketRun | null): T[] {
  const rank = (run: T) => {
    const ticket = ticketOf(run);
    if (!ticket || !ticketActive(ticket)) return 2;
    return ticketPhase(ticket.phase).tone === "waiting" || ticket.needs === "person" ? 0 : 1;
  };
  return [...runs].sort((a, b) => rank(a) - rank(b));
}

export function canStopTicket(run: TicketRun): boolean {
  return ticketActive(run);
}

/** What Stop does, asked before it: it ends a run, or only switches off the machine of one that has ended. */
export function stopTicketQuestion(run: TicketRun): { title: string; body: string; action: string } {
  const name = run.ticket ? `#${run.ticket.number}` : "this ticket";
  return run.over
    ? { title: `Switch off the VM of ${name}?`, body: "Its run is over and its VM is still on. Nothing else changes.", action: "Switch it off" }
    : { title: `Stop ${name}?`, body: "Autopilot ends, its VM is put to sleep and the ticket is free to be taken again. An open pull request stays open.", action: "Stop the ticket" };
}

/** Where something reached the repository that TerminalX did not decide. */
export interface OutsideMerge {
  /** "main", or "the tag v1.2". */
  place: string | null;
  commit: string | null;
  at: number | null;
  by: string | null;
  url: string | null;
}

export function outsideMerge(value: unknown): OutsideMerge | null {
  if (!isObject(value)) return null;
  const ref = text(value.ref);
  return {
    place: ref ? (value.kind === "tag" ? `the tag ${ref}` : ref) : null,
    commit: text(value.commit)?.slice(0, 10) ?? null,
    at: amount(value.at),
    by: text(value.by),
    url: link(value.url),
  };
}

/** The alarm of an automation paused with `merged-outside`: what to look at, as far as the server says it. */
export function outsideMergeText(value: unknown): string {
  const seen = outsideMerge(value);
  // A ref without a commit is one that is gone: there is nothing to open, and nothing "reached" it.
  if (seen?.place && !seen.commit) return `${seen.by ?? "Somebody"} deleted or moved ${seen.place}, which TerminalX did not decide. The automation is paused. Look at the repository before you resume.`;
  const what = `Something reached ${seen?.place ?? "the default branch or a tag"}${seen?.commit ? ` (${seen.commit})` : ""}${seen?.by ? `, pushed by ${seen.by},` : ""} that TerminalX did not decide.`;
  return `${what} The automation is paused. Look at ${seen?.commit ? "that commit" : "it"} before you resume.`;
}

/**
 * Whether an automation's tickets can change while somebody looks: a new one may
 * come at any moment while it is active, and those at work go on after a pause.
 */
export function ticketsMayChange(automation: { githubTrigger?: { event: string } | null; state?: string | null; tickets?: unknown }): boolean {
  if (automation.githubTrigger?.event !== TICKET_EVENT) return false;
  return automation.state === "active" || liveTickets(ticketCounts(automation.tickets)) > 0;
}

/** Beside "Merge when verified": the rule people meet most often, so it is said where that is chosen. */
export const EXISTING_TEST_RULE = "A ticket that changes an existing test waits for you; one that only adds tests does not.";

/** What becomes of a ticket that changed existing tests, where the others are merged without a person. Only a clear yes lets it through. */
export function changedTestsText(autopilot: unknown): string {
  return isObject(autopilot) && autopilot.mergeChangedTests === true ? "A ticket that changes an existing test is merged too." : EXISTING_TEST_RULE;
}

/** Whether an automation's tickets are merged without a person, by the settings as the server sent them. */
export function mergesWhenVerified(autopilot: unknown): boolean {
  return isObject(autopilot) && autopilot.merge === "verified";
}

/** A refusal about the repositories of a workspace, with their names where the server gave them; null for any other code. */
export function repositoryRefusal(code: string, names?: string): string | null {
  if (code === "cloud_ticket_repository_not_connected") return `Connect ${names ?? "every private repository of this workspace"} through the GitHub App first. A ticket's VM gets no personal GitHub sign-in.`;
  if (code === "cloud_ticket_repository_not_in_workspace") return `This workspace does not contain ${names ?? "that repository"}, so its VMs could not work on those tickets. Choose another repository, or a workspace that has it.`;
  if (code === "cloud_workspace_repository_verification_unavailable") return "GitHub could not be reached to check the repositories, so nothing was changed. Try again in a moment.";
  return null;
}

/**
 * What the workspace has and a ticket's VM does not get; null where nothing is
 * held back. By name; a server that keeps the names from a reader sends the
 * entries without one, and then their number is said.
 */
export function withheldText(value: unknown): string | null {
  const items = (Array.isArray(value) ? value : []).filter(isObject);
  const part = (wanted: (kind: unknown) => boolean, one: string, many: string) => {
    const found = items.filter((item) => wanted(item.kind));
    const names = found.flatMap((item) => text(item.name) ?? []);
    const what = found.length === 1 ? one : many;
    if (!found.length) return null;
    return names.length === found.length ? `${names.join(", ")} (${what})` : `${found.length} ${what}`;
  };
  const parts = [
    part((kind) => kind === "secret", "secret that holds a GitHub token or private key", "secrets that hold a GitHub token or private key"),
    part((kind) => kind === "mcp-server", "MCP server signed in as a person", "MCP servers signed in as a person"),
    part((kind) => kind !== "secret" && kind !== "mcp-server", "other", "others"),
  ].filter(Boolean);
  return parts.length ? `Held back from its VMs: ${parts.join("; ")}.` : null;
}

/** Start now skips the wait for a free place and nothing else, so it is offered for that wait alone. */
export function canStartTicketNow(run: TicketRun): boolean {
  return !run.over && run.waitReason === "parallel";
}

/** "45 min", "3 h 20 min". */
export function awakeText(seconds: number): string {
  const minutes = Math.round(seconds / 60);
  if (minutes < 1) return seconds > 0 ? "under 1 min" : "0 min";
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (!hours) return `${minutes} min`;
  return rest ? `${hours} h ${rest} min` : `${hours} h`;
}

/** What a run has used, "Awake 45 min · €0.09"; null for one that has not started, where zeros would say nothing. */
export function ticketUse(run: TicketRun, spend: Pick<TicketSpend, "currency" | "mixed"> | null): string | null {
  if (!run.awakeSeconds && !run.costMicros) return null;
  return [
    run.awakeSeconds !== null ? `Awake ${awakeText(run.awakeSeconds)}` : null,
    // Without a currency a cost is left out, not guessed.
    run.costMicros !== null && spend ? `${spendMoney(run.costMicros, spend)}${spend.mixed ? " USD or EUR" : ""}` : null,
  ].filter(Boolean).join(" · ") || null;
}

/** Money in the currency the server names: "$1.25", or "1.25 XYZ" where this device cannot write it. */
export function moneyText(micros: number, currency: string): string {
  const value = micros / 1_000_000;
  try {
    // A cost too small for two digits is still not nothing.
    const digits = value > 0 && value < 0.01 ? 4 : 2;
    return new Intl.NumberFormat("en-US", { style: "currency", currency, minimumFractionDigits: 2, maximumFractionDigits: digits }).format(value);
  } catch {
    return `${value.toFixed(2)} ${currency}`;
  }
}

/** An amount of a spend: with its currency, or as the plain sum where two currencies were added up. */
export function spendMoney(micros: number, spend: Pick<TicketSpend, "currency" | "mixed">): string {
  return spend.mixed ? (micros / 1_000_000).toFixed(2) : moneyText(micros, spend.currency);
}
/** Said after the amounts of a spend in two currencies. */
export const MIXED_CURRENCY = "in USD and EUR, added up";

/** Said beside every cost of a ticket run. */
export const COMPUTE_ONLY = "Computer time only. Storage and model usage are not included.";

/** An automation's tickets by what they are doing; null from a server that does not say. */
export function ticketCounts(value: unknown): TicketCounts | null {
  if (!isObject(value)) return null;
  const count = (key: string) => amount(value[key]) ?? 0;
  return { working: count("working"), asleep: count("asleep"), needsYou: count("needsYou"), queued: count("queued") };
}

/** Every ticket that is not over: at work, asleep, waiting for a person or queued. */
export function liveTickets(counts: TicketCounts | null): number {
  return counts ? counts.working + counts.asleep + counts.needsYou + counts.queued : 0;
}

/** Said once an automation with tickets was paused; null while it has none. */
export function pausedTicketsNotice(counts: TicketCounts | null): string | null {
  return liveTickets(counts) ? "Paused. Running turns finish, for 30 minutes at most. Then the VMs sleep." : null;
}

/** Said before an automation is deleted while it has tickets; null while it has none. */
export function deleteTicketsWarning(counts: TicketCounts | null): string | null {
  const live = liveTickets(counts);
  return live ? `Its ${live === 1 ? "ticket stops" : `${live} tickets stop`}. VMs are switched off and archived.` : null;
}

/** "1 needs you · 2 working · 3 asleep · 4 queued", what needs a person first; without the zeros. */
export function ticketCountsText(counts: TicketCounts): string {
  const parts = [
    counts.needsYou ? `${counts.needsYou} ${counts.needsYou === 1 ? "needs" : "need"} you` : null,
    counts.working ? `${counts.working} working` : null,
    counts.asleep ? `${counts.asleep} asleep` : null,
    counts.queued ? `${counts.queued} queued` : null,
  ].filter(Boolean);
  return parts.join(" · ") || "No tickets at work";
}

export function ticketSpend(value: unknown): TicketSpend | null {
  if (!isObject(value)) return null;
  const currency = text(value.currency);
  const last24hMicros = amount(value.last24hMicros);
  if (!currency || last24hMicros === null) return null;
  return { currency, mixed: value.mixedCurrency === true, last24hMicros, monthMicros: amount(value.monthMicros), dailyCapMicros: amount(value.dailyCapMicros) };
}

/** "$1.25 of $5.00 in the last 24 hours". */
export function ticketSpendText(spend: TicketSpend): string {
  const spent = spendMoney(spend.last24hMicros, spend);
  const line = spend.dailyCapMicros === null
    ? `${spent} in the last 24 hours`
    : `${spent} of ${spendMoney(spend.dailyCapMicros, spend)} in the last 24 hours`;
  return spend.mixed ? `${line}, ${MIXED_CURRENCY}` : line;
}

/** The automation's own cap is used up: nothing of it starts until some of the 24 hours have passed. */
export function ticketCapReached(spend: TicketSpend): boolean {
  return spend.dailyCapMicros !== null && spend.last24hMicros >= spend.dailyCapMicros;
}
