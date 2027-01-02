import { scoreFleetCandidates } from "@terminalx/portable/fleetPlacement";
import type { NewSessionOptions, NewSessionProject } from "./host-api";
import type { MachineVitals } from "./machine-vitals";
import { agentDefaults, chooseStartTarget, initialChoices, type NewSessionChoices } from "./new-session";

/** A machine that a new session could start on, as it answered. */
export interface MachineOffer {
  id: string;
  name: string;
  /** The machine in use: where the person is working now. */
  inUse: boolean;
  transport: "direct" | "relay" | null;
  /** Null where it cannot start sessions for this phone. */
  options: NewSessionOptions | null;
  vitals: MachineVitals | null;
  working: number;
}

/** A machine that is about as free is not worth leaving the one in use for. */
const IN_USE_WEIGHT = 1.5;
const MB = 1024 * 1024;

/** Another machine's copy of the same repository. Project ids are each machine's own, and two repositories can share a name. */
function sameRepository(projects: readonly NewSessionProject[], project: NewSessionProject): NewSessionProject | null {
  const copies = project.repository ? projects.filter((candidate) => candidate.repository === project.repository) : [];
  return copies.find(({ name }) => name === project.name) ?? copies[0] ?? null;
}

/**
 * The project on a machine the person chose. Where one of the two does not say which repository it is, the name has to
 * do: the person sees it on the form. Two that are known to differ are never taken for each other.
 */
const likelyProject = (projects: readonly NewSessionProject[], project: NewSessionProject) =>
  sameRepository(projects, project)
  ?? projects.find((candidate) => candidate.name === project.name && candidate.git === project.git && !(candidate.repository && project.repository))
  ?? null;

/**
 * The machine to start on: of those that have the project's repository and the agent the form opens with, the one with
 * the most free, by the rule the desktop places work with. The form goes there by itself, so a name is not enough. Null when there is nothing to choose between.
 */
export function suggestMachine(offers: readonly MachineOffer[], now: number): string | null {
  const ready = offers.filter((offer) => offer.options?.agents.some((agent) => agent.available));
  const here = ready.find((offer) => offer.inUse);
  const wanted = here?.options ? initialChoices(here.options) : null;
  const where = wanted?.where;
  const project = where && "projectId" in where ? here!.options!.projects.find(({ id }) => id === where.projectId) ?? null : null;
  const fit = ready.filter(({ inUse, options }) => (!project || inUse || sameRepository(options!.projects, project)) && (!wanted?.agent || options!.agents.some((agent) => agent.available && agent.id === wanted.agent)));
  if (fit.length < 2) return here ? null : fit[0]?.id ?? null;
  // What is not measured cannot be compared: it neither takes the work from the machine in use nor loses it.
  if (here && !here.vitals) return null;
  const measured = fit.filter((offer) => offer.vitals);
  if (measured.length < 2) return here ? null : measured[0]?.id ?? fit[0]!.id;
  return scoreFleetCandidates(measured.map(({ id, name, inUse, transport, vitals, working }) => ({
    hostId: id,
    targetToken: id,
    kind: "machine",
    label: name,
    online: true,
    route: transport === "direct" ? "lan" : "relay",
    cores: vitals!.cores,
    cpuUsage: vitals!.cpu === null ? null : vitals!.cpu / 100,
    memTotalBytes: vitals!.totalMemoryMb === null ? null : vitals!.totalMemoryMb * MB,
    memAvailableBytes: vitals!.availableMemoryMb === null ? null : vitals!.availableMemoryMb * MB,
    activeTurns: working,
    availableAgents: [],
    observedAtMs: vitals!.heardAt,
    weight: inUse ? IN_USE_WEIGHT : 1,
  })), now).recommendedHostId;
}

/**
 * The form on another machine: what the person wrote and attached stays, and so do the project, the agent and how it
 * runs, where that machine has them too. What it does not have is set as its own form opens. A branch, a pull request
 * and an account are the other machine's own, and start over.
 */
export function moveChoices(choices: NewSessionChoices, from: NewSessionOptions, to: NewSessionOptions): NewSessionChoices {
  const fresh = initialChoices(to);
  const { where } = choices;
  const project = where && "projectId" in where ? from.projects.find(({ id }) => id === where.projectId) ?? null : null;
  const there = project ? likelyProject(to.projects, project) : null;
  const nextWhere = where && "projectId" in where
    ? there ? { projectId: there.id, useWorktree: where.useWorktree } : fresh.where
    : where ?? fresh.where;
  const agent = to.agents.find((candidate) => candidate.available && candidate.id === choices.agent) ?? null;
  const model = agent?.models.find(({ id }) => id === choices.model) ?? null;
  const runs = !agent
    ? { agent: fresh.agent, model: fresh.model, effort: fresh.effort }
    : model
      ? { agent: agent.id, model: model.id, effort: choices.effort && model.efforts.includes(choices.effort) ? choices.effort : agentDefaults({ ...agent, models: [model] }).effort }
      : agentDefaults(agent);
  return chooseStartTarget({
    ...choices,
    where: nextWhere,
    ...runs,
    account: null,
    mode: to.modes.some(({ id }) => id === choices.mode) ? choices.mode : fresh.mode,
  }, { kind: "default" });
}
