import type { WorkspaceConnectionState, WorkspaceNotification } from "@terminalx/portable/workspace";
import type { CloudWorkspaceConnection } from "@/lib/api";

/** One automation as a machine sends it. */
export function wireAutomation(id: string, change: Record<string, unknown> = {}) {
  return {
    id, projectId: "P1", projectName: "api", revision: `${id}-r1`, isDuty: false, name: "Tickets", enabled: true, harness: "claude", model: "opus", effort: null,
    mode: "auto", prompt: "Work on {{title}}.", workspace: "newWorktree", sessionId: null, reuseSession: false, archiveOnComplete: false, keepLatestRunVisible: false,
    schedule: { kind: "preset", preset: "daily", hour: 9, minute: 0, weekdays: [], timezone: "UTC", dtstart: "2026-09-01T09:00:00Z" },
    missedRunGraceMinutes: 60, nextRunAt: "2026-12-26T09:00:00Z", created: "2026-12-01T00:00:00Z", modified: "2026-12-01T00:00:00Z",
    issueTrigger: { provider: "github", repo: "acme/api", query: "label:bot state:open", pollIntervalMinutes: 5, maxRunsPerTick: 3, runOnExisting: false, report: { comment: true, addLabels: [], removeLabels: [], openPr: false, onFailure: { comment: true, addLabels: [] } } },
    ...change,
  };
}

export function wirePipeline(id: string, state: string, modified: string, change: Record<string, unknown> = {}) {
  return {
    id, projectId: "P1", state, modified, created: "2026-12-01T00:00:00Z", stage: "merge", stopped: false, branch: "b", note: "Its checks failed.", round: 1, maxRounds: 3, events: [],
    issue: { provider: "github", id: "7", identifier: "#7", title: "Fix the date", url: "https://github.com/acme/api/issues/7" },
    author: { sessionId: "s7", tabId: "t7" }, reviewer: null, ...change,
  };
}

export function autopilotSettings(change: Record<string, unknown> = {}) {
  return {
    enabled: true, maxResolutions: 3, requirePerson: false, maxRounds: 3, mergeMethod: "merge",
    protected: { migrations: true, deploy: true, security: true, paths: [] }, ignoredChecks: [], fixChecks: { enabled: true, maxRounds: 3, rerunFirst: true }, ...change,
  };
}

export const EVERY_CAPABILITY = ["machine/1", "session/2", "agents/1", "pipeline/1", "automations/1"];

/** A paired machine that keeps automations, as its runtime answers for them. */
export class FakeAutomationMachine {
  connection = { state: "connecting" } as WorkspaceConnectionState;
  automations: Record<string, unknown>[] = [];
  runs: Record<string, unknown>[] = [];
  pipelines: Record<string, unknown>[] = [];
  readiness: Record<string, unknown> = { ready: true, repository: "acme/api", items: [] };
  /** By project id. A project no test speaks of has left its Trial. */
  autopilot: Record<string, Record<string, unknown>> = { P1: autopilotSettings() };
  calls: { method: string; params: Record<string, unknown> }[] = [];
  refuse: Record<string, Error> = {};
  runNow?: (params: Record<string, unknown>) => Record<string, unknown>;
  private stateListeners = new Set<(state: WorkspaceConnectionState) => void>();
  private listeners = new Set<(notification: WorkspaceNotification) => void>();

  constructor(readonly machineId: string, private capabilities = EVERY_CAPABILITY) {}

  hasCapability(capability: string) {
    return this.connection.state === "connected" && this.capabilities.includes(capability);
  }
  onState(listener: (state: WorkspaceConnectionState) => void) {
    this.stateListeners.add(listener);
    return () => void this.stateListeners.delete(listener);
  }
  onNotification(listener: (notification: WorkspaceNotification) => void) {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }
  onPipeline(listener: (pipeline: never) => void) {
    return this.onNotification((notification) => notification.event === "pipeline.changed" && listener(notification.params.pipeline as never));
  }
  async listPipelines() {
    return this.pipelines;
  }
  async listRuntimeAgents() {
    return [{ id: "claude", name: "Claude Code", caps: {}, modes: ["auto", "bypassPermissions"], defaultMode: "auto", models: [{ id: "opus", label: "Opus", isDefault: true, efforts: [], defaultEffort: null }] }];
  }
  async runtimeAgentsReport() {
    return { agents: await this.listRuntimeAgents(), missing: null };
  }
  onSessions() {
    return () => {};
  }
  onMachineChanged(listener: (change: { projects: unknown[] | null }) => void) {
    return this.onNotification((notification) => notification.event === "machine.changed" && listener({ projects: ((notification.params as { projects?: unknown[] }).projects) ?? null }));
  }
  async listSessions() {
    return [];
  }
  async listAgentTabs() {
    return [];
  }
  async machineProjects() {
    return [{ projectId: "P1", name: "storefront", path: "/srv/storefront", kind: "git", defaultBranch: "main", archived: false }];
  }
  async call(method: string, params: Record<string, unknown> = {}) {
    this.calls.push({ method, params });
    if (this.refuse[method]) throw this.refuse[method];
    if (method === "automations.list") return { automations: this.automations, issueStates: [], autopilot: this.autopilot };
    if (method === "automations.runs") return { automationId: params.automationId, runs: this.runs.filter((run) => run.automationId === params.automationId) };
    if (method === "automations.runNow") return { run: this.runNow?.(params) ?? { runId: "run-now", automationId: params.automationId, runNumber: 1, trigger: "manual", status: "pending", repeatCount: 1 } };
    if (method === "automations.readiness") return { readiness: this.readiness };
    if (method === "automations.save") {
      const id = (params.automationId as string) ?? "made";
      const saved = wireAutomation(id, { ...(params.input as object), revision: `${id}-r2` });
      this.automations = [...this.automations.filter((each) => each.id !== id), saved];
      return { automation: saved };
    }
    if (method === "automations.setEnabled") return { automation: { ...this.automations.find((each) => each.id === params.automationId), enabled: params.enabled } };
    if (method === "automations.saveAutopilot" || method === "automations.leaveTrial") {
      const id = params.projectId as string;
      const { trial, ...left } = this.autopilot[id]!;
      // As the runtime keeps them: a save leaves a Trial as it is, and leaving it switches nothing on.
      this.autopilot = { ...this.autopilot, [id]: method === "automations.leaveTrial" ? { ...left, autoMerge: false } : { ...(params.settings as object), ...(trial ? { trial } : {}) } };
      return { projectId: id, settings: this.autopilot[id] };
    }
    return {};
  }
  asked(method: string) {
    return this.calls.filter((call) => call.method === method).map((call) => call.params);
  }
  tell(event: string, params: Record<string, unknown>) {
    for (const listener of [...this.listeners]) listener({ event, params } as WorkspaceNotification);
  }
  connect(state: "connected" | "reconnecting" = "connected") {
    this.connection = (state === "connected" ? { state, capabilities: this.capabilities, authority: "manage", runtimeVersion: "0.2.40" } : { state }) as unknown as WorkspaceConnectionState;
    for (const listener of [...this.stateListeners]) listener(this.connection);
  }
  asConnection(): CloudWorkspaceConnection {
    return { target: { kind: "machine", machineId: this.machineId }, client: this as never, activate: async () => {}, close: () => {} };
  }
}
