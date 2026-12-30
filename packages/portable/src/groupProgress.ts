import type { ProgressInput, ProgressPhase, ProgressStep } from "./progress";
import { latestSwarmLink, type Turn } from "./transcript";

/**
 * How far a team or a run is, from what it recorded itself. The shapes here
 * are the parts of the desktop's and the phone's own types that count.
 */

type MergeState = "merged" | "nothingToMerge" | "conflict" | "integrationFailed" | "skipped" | "failed";
export interface PieceFacts {
  title: string;
  state: "queued" | "running" | "stalled" | "verifying" | "done" | "blocked" | "failed" | "stopped" | "skipped" | "lead";
  toLead?: unknown;
  merge?: { state: MergeState; commit?: string };
  tries?: { verification?: { facts?: { commit?: string }; review?: { verifiers: { waiting?: unknown; verdict?: string; problem?: string }[] } } }[];
}

/** The check of a piece's current try, when it has one. */
function check(piece: PieceFacts) {
  return piece.tries?.[piece.tries.length - 1]?.verification;
}

/** The merge record that is about the result the piece is accepted with now. */
function currentMerge(piece: PieceFacts) {
  if (piece.state !== "done" || !piece.merge) return undefined;
  const accepted = check(piece)?.facts?.commit;
  return !accepted || accepted === piece.merge.commit ? piece.merge : undefined;
}

/** A piece whose accepted result did not get into the main agent's branch. */
export function unresolvedMerge(piece: PieceFacts): boolean {
  const state = currentMerge(piece)?.state;
  return state === "conflict" || state === "integrationFailed" || state === "failed";
}

/** The four groups a person thinks of a run's pieces in; the Board's columns and the progress line follow them. */
export type PieceGroup = "needsYou" | "working" | "waiting" | "settled";
export function pieceGroup(piece: PieceFacts): PieceGroup {
  if (unresolvedMerge(piece)) return "needsYou";
  switch (piece.state) {
    case "blocked":
      return piece.toLead ? "working" : "needsYou";
    case "failed":
      return "needsYou";
    case "verifying":
      return check(piece)?.review?.verifiers.some((verifier) => verifier.waiting && !verifier.verdict && !verifier.problem) ? "needsYou" : "working";
    case "running":
    case "stalled":
    case "lead":
      return "working";
    case "queued":
      return "waiting";
    case "done":
    case "skipped":
    case "stopped":
      return "settled";
  }
}

/** A run's pieces as steps. */
export function runSteps(pieces: readonly PieceFacts[]): ProgressStep[] {
  return pieces.map((piece) => {
    const group = pieceGroup(piece);
    const status = group === "needsYou" ? "needs_you" : group === "working" ? "in_progress" : group === "waiting" ? "pending"
      : piece.state === "done" ? "done" : piece.state === "stopped" ? "stopped" : "skipped";
    return { title: piece.title, status };
  });
}

export type TeamTaskState = "queued" | "active" | "blocked" | "needs_you" | "review" | "done" | "failed";
export interface TeamAgentFacts { name: string; state: string; tabId?: string }
export interface TeamFacts {
  overview?: { updatedAt?: string; overview: { tasks: readonly { title: string; owners: readonly string[]; state?: string }[] } } | null;
  tasks?: readonly { title: string; status: string; owner?: string }[];
  workers: readonly TeamAgentFacts[];
}

const ENDED_AGENT = new Set(["killed", "stopped", "done", "failed"]);
const handle = (name: string) => name.trim().replace(/^@+/, "").toLowerCase();

/** A task under way whose agents have all ended is not under way any more. One that was handed in stays so, whatever became of its agent: it waits to be looked at. */
export function reconcileTeamTask<S extends string>(state: S | undefined, owners: readonly string[], stateOf: (handle: string) => string | undefined): S | "done" | "failed" | undefined {
  if (state !== "active") return state;
  const agents = owners.map((owner) => stateOf(handle(owner))).filter((agent) => agent !== undefined);
  if (!agents.length || agents.some((agent) => !ENDED_AGENT.has(agent))) return state;
  return agents.every((agent) => agent === "done") ? "done" : "failed";
}

const TEAM_STATUS: Record<TeamTaskState, ProgressStep["status"]> = {
  queued: "pending", active: "in_progress", review: "in_progress", blocked: "blocked", needs_you: "needs_you", done: "done", failed: "failed",
};
const PLAN_STATE: Record<string, TeamTaskState> = { done: "done", inProgress: "active", blocked: "blocked", pending: "queued" };

/**
 * A team's tasks as steps: the overview the main agent published, else the
 * team's own plan. `changedAt` only for an overview, which is dated by itself.
 */
export function teamSteps(team: TeamFacts): { steps: ProgressStep[]; changedAt?: string } {
  const states = new Map(team.workers.map((agent) => [handle(agent.name), agent.state]));
  const step = (title: string, owners: readonly string[], raw: string | undefined): ProgressStep => {
    const state = reconcileTeamTask(raw, owners, (name) => states.get(name)) ?? "queued";
    const by = owners.map((owner) => `@${handle(owner)}`).join(", ");
    return { title, status: TEAM_STATUS[state as TeamTaskState] ?? "pending", ...(by ? { by } : {}) };
  };
  const published = team.overview?.overview.tasks;
  if (published?.length) return { steps: published.map((task) => step(task.title, task.owners, task.state)), changedAt: team.overview?.updatedAt };
  return {
    steps: (team.tasks ?? []).map((task) => {
      const owners = task.owner ? [task.owner] : [];
      return task.status === "skipped" ? { title: task.title, status: "skipped" as const } : step(task.title, owners, PLAN_STATE[task.status]);
    }),
  };
}

/** The agents of a team at work now, its main agent not counted: that one is this chat. */
export function agentsWorking(team: TeamFacts, tabId?: string): number {
  return team.workers.filter((agent) => agent.state === "working" && agent.tabId !== tabId && handle(agent.name) !== "coordinator").length;
}

/** Whether this chat speaks for the whole team. An agent's own chat shows that agent's own steps. */
export function speaksForTeam(team: TeamFacts, tabId: string | undefined): boolean {
  const own = tabId ? team.workers.find((agent) => agent.tabId === tabId) : undefined;
  return !own || handle(own.name) === "coordinator";
}

/**
 * A chat's progress with its team in place of its own steps. Left alone in an
 * agent's own chat, and once the person went on to other things after the team
 * had ended. A team without tasks on record keeps the main agent's own steps
 * and says how many agents work.
 */
export function withTeam(input: ProgressInput, team: TeamFacts, turns: readonly Turn[], tabId?: string): ProgressInput {
  if (!speaksForTeam(team, tabId)) return input;
  const agents = agentsWorking(team, tabId);
  const last = turns.at(-1);
  if (!agents && (!last || latestSwarmLink(turns)?.turn !== last)) return input;
  const { steps, changedAt } = teamSteps(team);
  return steps.length ? { ...input, scope: "Team", agents, steps: { items: steps, changedAt }, report: null, focus: undefined } : { ...input, agents };
}

export interface RunFacts {
  state: "planned" | "awaitingApproval" | "running" | "needsYou" | "verifying" | "merging" | "done" | "stopped" | "failed";
  pieces: readonly PieceFacts[];
  modified: string;
  inTurn?: number;
  /** Paused at a usage limit, and it goes on by itself at the reset. */
  pause?: { byItself?: boolean; resumeAt?: unknown } | null;
}

const RUN_PHASE: Record<Exclude<RunFacts["state"], "planned">, ProgressPhase> = {
  awaitingApproval: "waiting", needsYou: "waiting", running: "working", verifying: "working", merging: "working", done: "ended", stopped: "stopped", failed: "failed",
};

/** A chat's progress with the run it leads in place of its own steps, until the person writes again after its end. */
export function withRun(input: ProgressInput, run: RunFacts, turns: readonly Turn[]): ProgressInput {
  if (run.state === "planned" || !run.pieces.length) return input;
  const phase = run.state === "needsYou" && run.pause?.byItself && run.pause.resumeAt ? "paused" : RUN_PHASE[run.state];
  const over = phase === "ended" || phase === "stopped" || phase === "failed";
  const asked = turns.filter((turn) => turn.prompt && !turn.prompt.bot).at(-1)?.ts;
  if (over && asked && Date.parse(asked) > Date.parse(run.modified)) return input;
  const agents = over ? 0 : run.inTurn ?? run.pieces.filter((piece) => piece.state === "running" || piece.state === "stalled").length;
  return {
    ...input,
    // A question the main agent asks in this chat stays the first thing said.
    phase: input.phase === "waiting" ? "waiting" : phase,
    scope: "Run", agents, steps: { items: runSteps(run.pieces) }, report: null, focus: undefined,
  };
}
