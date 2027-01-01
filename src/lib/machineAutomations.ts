import { useSyncExternalStore } from "react";
import { pipelineGroup } from "@terminalx/portable/pipelineSummary";
import type { RuntimeIssuePipeline, WorkspaceRpcClient } from "@terminalx/portable/workspace";
import type { CloudWorkspaceConnection } from "@/lib/api";
import { getMachineConnections, subscribeMachineConnections } from "@/lib/machineConnections";
import { endedBadly, heldByPause } from "@/lib/automationOutcome";
import { noteAutomationWaits, noteMachineAutomationFailure, noteMachinePipeline } from "@/lib/notify";
import { machineProjectKey, machineSessionKey, parseMachineKey } from "@/types/target";
import type { Automation, AutomationInput, AutomationIssueState, AutomationReadiness, AutomationRun } from "@/types/automations";
import type { IssuePipeline, IssuePipelineSettings } from "@/types/issuePipeline";

/** The runs whose wait behind a paused queue was told: once for each message. */
const toldToWait = new Set<string>();

/**
 * The automations of paired machines (`automations/1`). They run in the
 * machine's own background service, with this computer asleep or away; here
 * they are read, changed and started, and their news is told.
 *
 * One is shown as this computer's own are, under keys instead of paths: its
 * `id` is {@link machineAutomationId}, its project a `machine:` project key
 * and its session a `machine:` session key, which no local command takes.
 *
 * What a machine last said is kept, so one that cannot be reached still shows
 * what runs there. Its prompts and commands are not saved on this computer.
 */
export const AUTOMATIONS_CAPABILITY = "automations/1";

export interface MachineAutomationsEntry {
  automations: Automation[];
  issueStates: Record<string, AutomationIssueState>;
  runs: Record<string, AutomationRun[]>;
  pipelines: IssuePipeline[];
  /** How Autopilot treats each project there, by the project's id. Empty until the machine has answered. */
  autopilot: Record<string, IssuePipelineSettings>;
  /** `live` while the machine is connected and has answered; else what it last said. */
  source: "live" | "cache";
  /** When it last answered, ms since the epoch. */
  syncedAt: number | null;
  /** Its runs and pipelines have been read since this window opened: before that, their absence means nothing. */
  runsRead: boolean;
  /** Why it could not be read, while connected. */
  error: string | null;
}

export interface MachineAutomationsState {
  machines: Record<string, MachineAutomationsEntry>;
}

type Wire = Record<string, unknown> & { id: string; projectId: string; projectName: string; revision: string; sessionId?: string | null };

const STORAGE_KEY = "terminalx.machineAutomations.v1";
/** The newest runs read of an automation that works on tickets, for how its Autopilot stands. */
const RECENT_RUNS = 20;
/** The most notices one connect raises: a week away is not a hundred banners. */
const NEWS_AT_ONCE = 5;

const EMPTY: MachineAutomationsEntry = { automations: [], issueStates: {}, runs: {}, pipelines: [], autopilot: {}, source: "cache", syncedAt: null, runsRead: false, error: null };

const PREFIX = "machine-automation:";

export function machineAutomationId(machineId: string, automationId: string): string {
  return `${PREFIX}${machineId}:${automationId}`;
}

export function isMachineAutomationId(id: string): boolean {
  return id.startsWith(PREFIX);
}

function parseId(id: string): { machineId: string; automationId: string } {
  const [machineId = "", automationId = ""] = id.slice(PREFIX.length).split(":");
  return { machineId, automationId };
}

function fromWire(machineId: string, wire: Wire): Automation {
  const { id, projectId, projectName, revision, sessionId, isDuty: _isDuty, ...rest } = wire;
  return {
    ...(rest as unknown as Automation),
    id: machineAutomationId(machineId, id),
    projectPath: machineProjectKey(machineId, projectId),
    sessionId: sessionId ? machineSessionKey(machineId, projectId, sessionId) : null,
    machine: { machineId, automationId: id, projectName, revision },
  };
}

/** An input as the machine takes it: its own ids, and no key or path of this computer's. */
export function inputForMachine(input: AutomationInput): Record<string, unknown> {
  const project = parseMachineKey(input.projectPath);
  if (!project?.projectId) throw new Error("Choose a project on that machine.");
  const { projectPath: _path, sessionId, ...rest } = input;
  return { ...rest, projectId: project.projectId, sessionId: sessionId ? (parseMachineKey(sessionId)?.sessionId ?? null) : null };
}

// ---- the store -------------------------------------------------------------

let state: MachineAutomationsState = { machines: {} };
const listeners = new Set<() => void>();
/** Runs a paired machine removed from history, so a late answer cannot bring one back. */
const removedRuns = new Set<string>();
let booted = false;

function publish() {
  for (const listener of [...listeners]) listener();
}

export function subscribeMachineAutomations(listener: () => void): () => void {
  bootMachineAutomations();
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export function getMachineAutomations(): MachineAutomationsState {
  return state;
}

export function useMachineAutomations(): MachineAutomationsState {
  return useSyncExternalStore(subscribeMachineAutomations, getMachineAutomations, getMachineAutomations);
}

let listed: { from: MachineAutomationsState; pipelines: IssuePipeline[] } | null = null;

/**
 * The Autopilot runs of every paired machine, for the sessions they belong to.
 * The same array until something changes. A machine that is away may have
 * finished what it was last seen working on, so of its runs only those stand
 * that wait for a person or are over. After a launch there is only a run's
 * state until the machine answers, which names no session.
 */
export function getMachinePipelines(): readonly IssuePipeline[] {
  if (listed?.from !== state) {
    const pipelines = Object.values(state.machines).flatMap((entry) =>
      entry.pipelines.filter((pipeline) => !!pipeline.author?.sessionId && (entry.source === "live" || pipelineGroup(pipeline) !== "working")));
    listed = { from: state, pipelines };
  }
  return listed.pipelines;
}

/** Hear of changes to them. Only the window's start follows the machines (`bootMachineAutomations`): a list that is shown starts nothing. */
export function subscribeMachinePipelines(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

function setEntry(machineId: string, change: (before: MachineAutomationsEntry) => Partial<MachineAutomationsEntry>) {
  const before = state.machines[machineId] ?? EMPTY;
  state = { machines: { ...state.machines, [machineId]: { ...before, ...change(before) } } };
  publish();
  save();
}

function readSaved(): Record<string, MachineAutomationsEntry> {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}");
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const out: Record<string, MachineAutomationsEntry> = {};
    for (const [machineId, value] of Object.entries(raw as Record<string, Partial<MachineAutomationsEntry> | null>)) {
      if (!value || typeof value !== "object") continue;
      out[machineId] = {
        ...EMPTY,
        automations: Array.isArray(value.automations) ? value.automations.filter((each) => each?.machine && typeof each.id === "string" && each.schedule) : [],
        pipelines: Array.isArray(value.pipelines) ? value.pipelines.filter((each) => typeof each?.id === "string") : [],
        syncedAt: typeof value.syncedAt === "number" ? value.syncedAt : null,
      };
    }
    return out;
  } catch {
    return {};
  }
}

function save() {
  const out: Record<string, unknown> = {};
  for (const [machineId, entry] of Object.entries(state.machines)) {
    out[machineId] = {
      automations: entry.automations.map((automation) => ({ ...automation, prompt: "", precheck: null })),
      pipelines: entry.pipelines.map(({ id, state, modified }) => ({ id, state, modified })),
      syncedAt: entry.syncedAt,
    };
  }
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(out));
  } catch {
    // Storage refused: the next launch shows them once the machine answers.
  }
}

// ---- following the machines ---------------------------------------------------

function machineName(machineId: string): string {
  return getMachineConnections().machines.find((machine) => machine.machineId === machineId)?.name ?? "Machine";
}

function runFromWire(machineId: string, run: AutomationRun): AutomationRun {
  const id = machineAutomationId(machineId, run.automationId);
  const automation = state.machines[machineId]?.automations.find((each) => each.id === id);
  const project = automation ? parseMachineKey(automation.projectPath)?.projectId : null;
  return { ...run, automationId: id, sessionId: run.sessionId && project ? machineSessionKey(machineId, project, run.sessionId) : null };
}

/** A machine's Autopilot run, with the sessions it names as keys. One in a project the machine no longer has is left out. */
function pipelineFromWire(machineId: string, raw: RuntimeIssuePipeline): IssuePipeline | null {
  const projectId = typeof raw.projectId === "string" ? raw.projectId : null;
  if (!projectId) return null;
  const { issueBody: _issueBody, task: _task, ...rest } = raw;
  const pipeline = rest as unknown as IssuePipeline;
  const session = (id: string) => machineSessionKey(machineId, projectId, id);
  return {
    ...pipeline,
    projectPath: machineProjectKey(machineId, projectId),
    author: { ...pipeline.author, sessionId: session(pipeline.author.sessionId) },
    reviewer: pipeline.reviewer ? { ...pipeline.reviewer, sessionId: session(pipeline.reviewer.sessionId) } : null,
    resolver: pipeline.resolver ? { ...pipeline.resolver, sessionId: session(pipeline.resolver.sessionId) } : null,
  };
}

function upsertRun(runs: AutomationRun[], run: AutomationRun): AutomationRun[] {
  return [run, ...runs.filter((each) => each.runId !== run.runId)].sort((a, b) => b.runNumber - a.runNumber);
}

const worksOnTickets = (automation: Automation) => !!automation.issueTrigger || !!automation.eventTrigger;

interface Follow {
  connection: CloudWorkspaceConnection;
  stop: () => void;
}

const following = new Map<string, Follow>();

function follow(machineId: string, connection: CloudWorkspaceConnection): Follow {
  const client = connection.client;
  let generation = 0;
  const current = (mine: number) => mine === generation && following.get(machineId)?.connection === connection;

  const readList = async (mine: number) => {
    const list = await client.call<{ automations: Wire[]; issueStates: AutomationIssueState[]; autopilot: Record<string, IssuePipelineSettings> }>("automations.list");
    if (!current(mine)) return;
    const automations = list.automations.map((wire) => fromWire(machineId, wire));
    const known = new Set(automations.map((automation) => automation.id));
    setEntry(machineId, (before) => ({
      automations,
      issueStates: Object.fromEntries(list.issueStates.map((each) => {
        const id = machineAutomationId(machineId, each.automationId);
        return [id, { ...each, automationId: id }];
      })),
      runs: Object.fromEntries(Object.entries(before.runs).filter(([id]) => known.has(id))),
      autopilot: list.autopilot,
      source: "live",
      syncedAt: Date.now(),
      error: null,
    }));
  };

  const readRuns = async (mine: number) => {
    for (const automation of (state.machines[machineId]?.automations ?? []).filter(worksOnTickets)) {
      const runs = await fetchRuns(client, automation, RECENT_RUNS).catch(() => null);
      if (!current(mine)) return;
      if (runs) setEntry(machineId, (before) => ({ runs: { ...before.runs, [automation.id]: runs } }));
    }
  };

  /** What came to rest while nobody here was listening is told now, once. */
  const readPipelines = async (mine: number, away: MachineAutomationsEntry | undefined) => {
    if (!client.hasCapability("pipeline/1")) return;
    const pipelines = (await client.listPipelines()).flatMap((raw) => pipelineFromWire(machineId, raw) ?? []);
    if (!current(mine)) return;
    setEntry(machineId, () => ({ pipelines }));
    // The first time this computer hears of the machine, all of it is old.
    if (!away?.syncedAt) return;
    const before = new Map(away.pipelines.map((pipeline) => [pipeline.id, pipeline]));
    pipelines
      .filter((pipeline) => {
        const known = before.get(pipeline.id);
        return known ? known.state !== pipeline.state : Date.parse(pipeline.modified) > (away.syncedAt ?? 0);
      })
      .sort((a, b) => Date.parse(b.modified) - Date.parse(a.modified))
      .slice(0, NEWS_AT_ONCE)
      .forEach((pipeline) => noteMachinePipeline(pipeline, before.get(pipeline.id), machineName(machineId)));
  };

  /** A run that failed while this computer was away, by what its automation says of its last one. */
  const tellFailures = (away: MachineAutomationsEntry | undefined) => {
    if (!away?.syncedAt) return;
    const since = away.syncedAt;
    (state.machines[machineId]?.automations ?? [])
      .filter((automation) => (automation.lastOutcome === "failed" || automation.lastOutcome === "timedOut") && !!automation.lastRunAt && Date.parse(automation.lastRunAt) > since)
      .slice(0, NEWS_AT_ONCE)
      .forEach((automation) => noteMachineAutomationFailure(automation.name, null, machineName(machineId), automation.id));
  };

  const read = async () => {
    const mine = ++generation;
    const away = state.machines[machineId];
    if (!client.hasCapability(AUTOMATIONS_CAPABILITY)) return;
    try {
      await readList(mine);
      if (!current(mine)) return;
      tellFailures(away);
      await readPipelines(mine, away);
      await readRuns(mine);
      if (current(mine)) setEntry(machineId, () => ({ runsRead: true }));
    } catch (cause) {
      if (current(mine)) setEntry(machineId, () => ({ error: cause instanceof Error ? cause.message : String(cause) }));
    }
  };

  const offState = client.onState((next) => {
    if (next.state === "connected") void read();
    else {
      generation++;
      if (state.machines[machineId]?.source === "live") setEntry(machineId, () => ({ source: "cache" }));
    }
  });
  const offPipelines = client.onPipeline((raw) => {
    const pipeline = client.hasCapability(AUTOMATIONS_CAPABILITY) ? pipelineFromWire(machineId, raw) : null;
    if (!pipeline) return;
    const previous = state.machines[machineId]?.pipelines.find((each) => each.id === pipeline.id);
    setEntry(machineId, (before) => ({ pipelines: [pipeline, ...before.pipelines.filter((each) => each.id !== pipeline.id)], syncedAt: Date.now() }));
    if (previous?.state !== pipeline.state) noteMachinePipeline(pipeline, previous, machineName(machineId));
  });
  // A project added there comes with its own Autopilot settings, and a removed one takes its automations along.
  const offProjects = client.onMachineChanged(({ projects }) => {
    if (projects && client.hasCapability(AUTOMATIONS_CAPABILITY)) void readList(generation).catch(() => undefined);
  });
  const offEvents = client.onNotification((notification) => {
    if (!notification.event.startsWith("automations.")) return;
    const params = notification.params as Record<string, unknown>;
    if (notification.event === "automations.changed") {
      const mine = generation;
      void readList(mine).catch(() => undefined);
    } else if (notification.event === "automations.run" && params.run) {
      const run = runFromWire(machineId, params.run as AutomationRun);
      const known = state.machines[machineId]?.runs[run.automationId]?.find((each) => each.runId === run.runId);
      setEntry(machineId, (before) => ({ runs: { ...before.runs, [run.automationId]: upsertRun(before.runs[run.automationId] ?? [], run) }, syncedAt: Date.now() }));
      const automation = state.machines[machineId]?.automations.find((each) => each.id === run.automationId);
      if (automation && heldByPause(run) && !toldToWait.has(run.runId)) {
        toldToWait.add(run.runId);
        noteAutomationWaits(`${automation.name} on ${machineName(machineId)}`, run);
      }
      if (automation && known?.status !== run.status && endedBadly(run)) noteMachineAutomationFailure(automation.name, run, machineName(machineId));
    } else if (notification.event === "automations.runRemoved") {
      const id = machineAutomationId(machineId, String(params.automationId));
      const runId = String(params.runId);
      removedRuns.add(runId);
      setEntry(machineId, (before) => ({ runs: { ...before.runs, [id]: (before.runs[id] ?? []).filter((run) => run.runId !== runId) } }));
    } else if (notification.event === "automations.issueState" && params.state) {
      const next = params.state as AutomationIssueState;
      const id = machineAutomationId(machineId, next.automationId);
      setEntry(machineId, (before) => ({ issueStates: { ...before.issueStates, [id]: { ...next, automationId: id } } }));
    }
  });
  if (client.connection.state === "connected") queueMicrotask(() => void read());

  return {
    connection,
    stop: () => {
      generation++;
      offState();
      offPipelines();
      offEvents();
      offProjects();
      if (state.machines[machineId]?.source === "live") setEntry(machineId, () => ({ source: "cache" }));
    },
  };
}

function reconcile() {
  const connections = getMachineConnections();
  for (const [machineId, follower] of [...following]) {
    if (connections.connections[machineId] !== follower.connection) {
      following.delete(machineId);
      follower.stop();
    }
  }
  for (const [machineId, connection] of Object.entries(connections.connections)) {
    if (!following.has(machineId)) following.set(machineId, follow(machineId, connection));
  }
  if (connections.ready && !connections.error) {
    const paired = new Set(connections.machines.map((machine) => machine.machineId));
    const kept = Object.entries(state.machines).filter(([machineId]) => paired.has(machineId));
    if (kept.length !== Object.keys(state.machines).length) {
      state = { machines: Object.fromEntries(kept) };
      publish();
      save();
    }
  }
}

/** Follow the machines this window is connected to. Their news is told with the page closed too. */
export function bootMachineAutomations() {
  if (booted) return;
  booted = true;
  state = { machines: readSaved() };
  subscribeMachineConnections(reconcile);
  reconcile();
}

// ---- what a person does ---------------------------------------------------------

function clientOf(machineId: string): WorkspaceRpcClient {
  const connection = getMachineConnections().connections[machineId];
  if (!connection || connection.client.connection.state !== "connected") throw new Error(`${machineName(machineId)} is not connected. Its automations go on there; change them once it is back.`);
  return connection.client;
}

function take(machineId: string, wire: Wire): Automation {
  const automation = fromWire(machineId, wire);
  setEntry(machineId, (before) => ({
    automations: before.automations.some((each) => each.id === automation.id) ? before.automations.map((each) => (each.id === automation.id ? automation : each)) : [...before.automations, automation],
  }));
  return automation;
}

function placeOf(id: string) {
  const { machineId, automationId } = parseId(id);
  const automation = state.machines[machineId]?.automations.find((each) => each.id === id);
  return { machineId, automationId, revision: automation?.machine?.revision };
}

async function fetchRuns(client: WorkspaceRpcClient, automation: Automation, limit: number): Promise<AutomationRun[]> {
  const { machineId, automationId } = parseId(automation.id);
  const answer = await client.call<{ runs: AutomationRun[] }>("automations.runs", { automationId, limit });
  return answer.runs.filter((run) => !removedRuns.has(run.runId)).map((run) => runFromWire(machineId, run));
}

export async function createMachineAutomation(input: AutomationInput): Promise<Automation> {
  const machineId = parseMachineKey(input.projectPath)?.machineId ?? "";
  const answer = await clientOf(machineId).call<{ automation: Wire }>("automations.save", { input: inputForMachine(input) });
  return take(machineId, answer.automation);
}

/** `from`: the revision the change was made from; without one, the state last read here. */
export async function updateMachineAutomation(id: string, input: AutomationInput, from?: string): Promise<Automation> {
  const { machineId, automationId, revision } = placeOf(id);
  const answer = await clientOf(machineId).call<{ automation: Wire }>("automations.save", { automationId, revision: from ?? revision, input: inputForMachine(input) });
  return take(machineId, answer.automation);
}

export async function setMachineAutomationEnabled(id: string, enabled: boolean): Promise<Automation> {
  const { machineId, automationId, revision } = placeOf(id);
  const answer = await clientOf(machineId).call<{ automation: Wire }>("automations.setEnabled", { automationId, revision, enabled });
  return take(machineId, answer.automation);
}

export async function deleteMachineAutomation(id: string): Promise<void> {
  const { machineId, automationId } = placeOf(id);
  await clientOf(machineId).call("automations.delete", { automationId });
  setEntry(machineId, (before) => ({ automations: before.automations.filter((each) => each.id !== id) }));
}

export async function runMachineAutomationNow(id: string): Promise<AutomationRun> {
  const { machineId, automationId } = placeOf(id);
  const answer = await clientOf(machineId).call<{ run: AutomationRun }>("automations.runNow", { automationId });
  const run = runFromWire(machineId, answer.run);
  // Its own events may have come first, and know more than this.
  const known = state.machines[machineId]?.runs[id]?.find((each) => each.runId === run.runId);
  if (!known && !removedRuns.has(run.runId)) setEntry(machineId, (before) => ({ runs: { ...before.runs, [id]: upsertRun(before.runs[id] ?? [], run) } }));
  return known ?? run;
}

export async function loadMachineAutomationRuns(id: string): Promise<AutomationRun[]> {
  const { machineId } = placeOf(id);
  const automation = state.machines[machineId]?.automations.find((each) => each.id === id);
  if (!automation) return [];
  const runs = await fetchRuns(clientOf(machineId), automation, 100);
  setEntry(machineId, (before) => ({ runs: { ...before.runs, [id]: runs } }));
  return runs;
}

export async function machineAutomationReadiness(input: AutomationInput): Promise<AutomationReadiness> {
  const machineId = parseMachineKey(input.projectPath)?.machineId ?? "";
  const answer = await clientOf(machineId).call<{ readiness: AutomationReadiness }>("automations.readiness", { input: inputForMachine(input) });
  return answer.readiness;
}

async function changeAutopilot(projectPath: string, method: string, params: Record<string, unknown>): Promise<IssuePipelineSettings> {
  const project = parseMachineKey(projectPath);
  if (!project?.projectId) throw new Error("Choose a project on that machine.");
  const { machineId, projectId } = project;
  const { settings } = await clientOf(machineId).call<{ settings: IssuePipelineSettings }>(method, { projectId, ...params });
  setEntry(machineId, (before) => ({ autopilot: { ...before.autopilot, [projectId]: settings } }));
  return settings;
}

/** How Autopilot treats a machine's project from now on. As on this computer, a save does not end a Trial. */
export function saveMachineAutopilot(projectPath: string, settings: IssuePipelineSettings): Promise<IssuePipelineSettings> {
  return changeAutopilot(projectPath, "automations.saveAutopilot", { settings });
}

export function leaveMachineTrial(projectPath: string): Promise<IssuePipelineSettings> {
  return changeAutopilot(projectPath, "automations.leaveTrial", {});
}

/** How the tickets of a machine's automation stand with Autopilot, which goes on after a run's first turn ended. */
export function machineTickets(entry: MachineAutomationsEntry | undefined, automationId: string): { needsYou: number; working: number } {
  const carried = new Set((entry?.runs[automationId] ?? []).flatMap((run) => run.awaitsPipeline ?? []));
  const pipelines = (entry?.pipelines ?? []).filter((pipeline) => carried.has(pipeline.id) && !pipeline.stopped);
  return {
    needsYou: pipelines.filter((pipeline) => pipeline.state === "needsYou" || pipeline.state === "readyToMerge").length,
    working: pipelines.filter((pipeline) => pipeline.state === "working" || pipeline.state === "waiting").length,
  };
}

export function resetMachineAutomationsForTests() {
  for (const follower of following.values()) follower.stop();
  following.clear();
  listeners.clear();
  removedRuns.clear();
  booted = false;
  state = { machines: {} };
}

if (import.meta.hot) import.meta.hot.accept(() => window.location.reload());
