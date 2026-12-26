/**
 * Desktop Fleet Control Bridge (`fleet_control_request` -> `fleet_control_reply`).
 *
 * Bridges the detached Rust runtime's `ProductionHostRpcTransport` (used by
 * `FleetSwarmRelay` & `SwarmHost`) to the desktop window's authenticated
 * `WorkspaceRpcClient` connections for paired machines and Cloud VMs.
 */

import { listen } from "@tauri-apps/api/event";
import type { WorkspaceRpcClient } from "@terminalx/portable/workspace";
import { runtimeResources } from "@terminalx/portable/workspaceGit";
import { invoke } from "@/lib/api";
import { connectedCloudClient, subscribeCloudConnections } from "@/lib/cloudConnections";
import { buildClientFallbackPreview } from "@/lib/fleetPlacement";
import { getMachineConnections, subscribeMachineConnections } from "@/lib/machineConnections";
import type { SwarmMachineTarget } from "@/lib/swarmBoard";
import { getSwarmSnapshot, listSwarms } from "@/lib/swarmClient";
import { cloudWorkspaceKey } from "@/types/target";

export const FLEET_CONTROL_REQUEST_EVENT = "fleet_control_request";

type Params = Record<string, unknown>;

interface FleetControlRequest {
  id: string;
  action: string;
  params?: Params;
}

interface Followed {
  client: WorkspaceRpcClient;
  detach: (() => void) | null;
}

/** The remote workers this window follows, by target, session and tab. */
const followed = new Map<string, Followed>();
/** The devices swarm workers are on, by target token. */
const workerDevices = new Set<string>();

/** The seq of the last turn end reported for each remote worker, kept so that a restart neither loses nor repeats one. */
const REPORTED_KEY = "terminalx.fleet.reported.v1";
const REPORTED_KEEP = 200;

function reportedSeqs(): Record<string, number> {
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(REPORTED_KEY) ?? "{}");
    return kept && typeof kept === "object" && !Array.isArray(kept) ? (kept as Record<string, number>) : {};
  } catch {
    return {};
  }
}

function keepReportedSeq(key: string, seq: number | null) {
  const { [key]: _before, ...rest } = reportedSeqs();
  // The newest last, so the oldest go first when there are too many.
  const entries = seq === null ? Object.entries(rest) : [...Object.entries(rest), [key, seq] as const];
  try {
    localStorage.setItem(REPORTED_KEY, JSON.stringify(Object.fromEntries(entries.slice(-REPORTED_KEEP))));
  } catch {
    /* No storage: after a restart a worker is followed from where its history ends. */
  }
}

const workerKey = (targetToken: string, sessionId: string, tabId: string) => `${targetToken}\0${sessionId}\0${tabId}`;

function unfollow(key: string) {
  const entry = followed.get(key);
  followed.delete(key);
  entry?.detach?.();
}

/** What the board says for a worker whose turn was stopped before it reported. */
const STOPPED_REPORT = "@coordinator My turn was stopped on the device before it finished.";

/** Longest report sent to the board. Its end is always kept: that is where a worker says [done] or names who it answers. */
const REPORT_LIMIT = 16_000;

function boundedReport(text: string): string {
  const report = text.trim();
  if (report.length <= REPORT_LIMIT) return report;
  const end = report.slice(-REPORT_LIMIT / 4);
  const start = report.slice(0, REPORT_LIMIT - end.length);
  return `${start}\n\n[${report.length - REPORT_LIMIT} characters left out]\n\n${end}`;
}

/** Let the runtime stop the workers killed while their device was away, and send what waits for the others. */
function resumeRemoteWorkers(): Promise<unknown> {
  return invoke("swarm_resume_remote_workers").catch(() => undefined);
}

function resolveTargetClient(targetToken: string): {
  client: WorkspaceRpcClient;
  kind: "machine" | "cloud";
} {
  const trimmed = targetToken.trim();
  const machineStore = getMachineConnections();

  if (trimmed.startsWith("machine:") || trimmed.startsWith("ssh:")) {
    const hostId = trimmed.replace(/^(?:machine|ssh):/, "");
    const direct = machineStore.connections[hostId]?.client;
    if (direct && direct.connection.state === "connected") {
      return { client: direct, kind: "machine" };
    }
    const matched = machineStore.machines.find(
      (m) =>
        m.machineId === hostId ||
        m.name.toLowerCase() === hostId.toLowerCase(),
    );
    if (matched) {
      const conn = machineStore.connections[matched.machineId]?.client;
      if (conn && conn.connection.state === "connected") {
        return { client: conn, kind: "machine" };
      }
    }
    throw new Error(`Target host '${trimmed}' is not connected.`);
  }

  if (trimmed.startsWith("cloud:")) {
    const rest = trimmed.slice("cloud:".length);
    const [orgId, workspaceId] = rest.split(":");
    if (orgId && workspaceId) {
      const client = connectedCloudClient(cloudWorkspaceKey(orgId, workspaceId));
      if (client && client.connection.state === "connected") {
        return { client, kind: "cloud" };
      }
    }
    throw new Error(`Target Cloud VM '${trimmed}' is not connected.`);
  }

  throw new Error(`Unsupported remote fleet target '${trimmed}'.`);
}

interface TurnEnd {
  type?: string;
  text?: string;
  status?: string;
  finalText?: string;
  detail?: string;
  error?: string;
}

/**
 * Follow a remote worker's tab and report the end of each of its turns to its
 * swarm. `fresh`: the tab was just made, so everything in it is news. Else
 * only what ended after the last report is. When no report is known, that is
 * what ends from now on, and, when its swarm still waits for it
 * (`owesReport`), the end of its last turn.
 */
function followRemoteWorker(client: WorkspaceRpcClient, targetToken: string, sessionId: string, tabId: string, known: { fresh?: boolean; owesReport?: boolean } = {}): void {
  const key = workerKey(targetToken, sessionId, tabId);
  workerDevices.add(targetToken);
  if (followed.get(key)?.client === client) return;
  unfollow(key);
  const entry: Followed = { client, detach: null };
  followed.set(key, entry);
  if (known.fresh) keepReportedSeq(key, 0);

  let reported: number | undefined = reportedSeqs()[key];
  let newest = 0;
  let missed: (() => void) | null = null;
  let text = "";
  let turnEnded = false;
  let sending: Promise<unknown> = Promise.resolve();

  const turnCompleted = (seq: number, payload: TurnEnd) => {
    const said = payload.finalText?.trim() || text;
    text = "";
    // Its first replay, with no report known: all of this is the past.
    if (reported === undefined) {
      missed = () => reportTurn(seq, payload, said);
      return;
    }
    if (seq >= 0) {
      if (seq <= reported) return;
      reported = seq;
    }
    reportTurn(seq, payload, said);
  };

  const reportTurn = (seq: number, payload: TurnEnd, said: string) => {
    turnEnded = true;
    const status = payload.status ?? "ok";
    // Stopped by a person there, or cut off by the device: not a failure, and what it had said
    // is not its report. The coordinator is told, or it would wait for one.
    const stopped = status === "aborted";
    const failed = status !== "ok" && !stopped;
    const summary = stopped ? STOPPED_REPORT : boundedReport(said) || null;
    const error = failed ? payload.detail?.trim() || payload.error?.trim() || `Remote turn ended with status '${status}'.` : null;
    sending = sending.then(async () => {
      if (followed.get(key) !== entry) return;
      try {
        const answer = await invoke<{ relayed?: boolean } | null>("swarm_remote_turn_completed", {
          sessionId,
          tabId,
          summary,
          failed,
          error,
          // Says which turn this is, so that one sent twice is posted once.
          ...(seq >= 0 ? { turnSeq: seq } : {}),
        });
        // Not on a board yet: a quick turn can end before the swarm has its worker's tab.
        if (answer?.relayed === false) throw new Error("not relayed");
        if (seq >= 0) keepReportedSeq(key, seq);
        followFailures = 0;
      } catch {
        // The runtime did not take it. Let go, and follow again soon: that replays it.
        if (followed.get(key) !== entry) return;
        unfollow(key);
        followSoon();
      }
    });
  };

  void client
    .subscribeSession(
      sessionId,
      tabId,
      (rawEvent) => {
        const event = rawEvent as { seq?: number; payload?: TurnEnd } | null;
        const payload = event?.payload;
        if (typeof event?.seq === "number") newest = Math.max(newest, event.seq);
        if (!payload || typeof payload !== "object") return;
        if (payload.type === "turn_started") {
          text = "";
          missed = null;
        }
        if ((payload.type === "assistant_text" || payload.type === "error") && typeof payload.text === "string" && payload.text.trim()) text = payload.text.trim();
        else if (payload.type === "turn_completed") turnCompleted(typeof event?.seq === "number" ? event.seq : -1, payload);
      },
      {
        onReplayed: () => {
          if (reported !== undefined) return;
          // A later replay (its runtime started again) holds the same past: count from here.
          reported = newest;
          if (known.owesReport && missed) missed();
          else keepReportedSeq(key, newest);
        },
        // A message that came during the turn waits until the tab is free, which can be after the turn's end.
        onStatus: (change) => {
          if (change.status === "in_progress" || !turnEnded) return;
          turnEnded = false;
          void sending.then(resumeRemoteWorkers);
        },
      },
    )
    .then((detach) => {
      if (followed.get(key) === entry) entry.detach = detach;
      else detach();
    })
    .catch(() => {
      if (followed.get(key) === entry) followed.delete(key);
    });
}

/** The token of a member's device, as the runtime's relay writes it; null for this computer. */
function memberTargetToken(target: SwarmMachineTarget): string | null {
  if (target.kind === "local" || target.kind === "auto") return null;
  const host = target.hostId.trim();
  if (target.kind === "cloud-vm") return /^cloud(-vm)?:/i.test(host) ? host : `cloud:${host}`;
  return host.toLowerCase().startsWith(`${target.kind}:`) ? host : `${target.kind}:${host}`;
}

const FOLLOW_AGAIN_MS = 1_000;
const FOLLOW_AGAIN_MAX_MS = 60_000;
const FOLLOW_AGAIN_TIMES = 12;
let followFailures = 0;
let followTimer: ReturnType<typeof setTimeout> | null = null;

/** Follow again after something failed, each time a little later, and not without end: a device that connects starts it anew. */
function followSoon() {
  if (followTimer || followFailures >= FOLLOW_AGAIN_TIMES) return;
  const wait = Math.min(FOLLOW_AGAIN_MS * 2 ** followFailures, FOLLOW_AGAIN_MAX_MS);
  followFailures += 1;
  followTimer = setTimeout(() => {
    followTimer = null;
    void followRemoteWorkers();
  }, wait);
}

/**
 * Follow every live worker on a connected device again, after a start, a
 * reload or a new connection, then let the runtime send what waited for them.
 */
export async function followRemoteWorkers(): Promise<void> {
  let swarms: Awaited<ReturnType<typeof listSwarms>>;
  try {
    swarms = await listSwarms();
  } catch {
    // The runtime does not answer yet.
    followSoon();
    return;
  }
  let remote = false;
  for (const swarm of swarms) {
    if (swarm.workerCount < 2) continue;
    const snapshot = await getSwarmSnapshot(swarm.swarmId).catch(() => {
      followSoon();
      return null;
    });
    for (const worker of snapshot?.workers ?? []) {
      const token = memberTargetToken(worker.machineTarget);
      if (!token) continue;
      remote = true;
      workerDevices.add(token);
      if (worker.state === "killed") continue;
      if (!worker.sessionId || !worker.tabId) {
        // Being started: its first turn can end before its swarm has its tab.
        followSoon();
        continue;
      }
      try {
        followRemoteWorker(resolveTargetClient(token).client, token, worker.sessionId, worker.tabId, { owesReport: worker.state === "working" });
      } catch {
        // Its device is away: followed when it connects.
      }
    }
  }
  // Not waited for: a device that hangs must not keep the workers of another from being followed.
  if (remote) void resumeRemoteWorkers();
}

async function resolveMachineProjectId(
  client: WorkspaceRpcClient,
  rpcParams: Params,
): Promise<string | undefined> {
  const explicitId =
    typeof rpcParams.projectId === "string" && rpcParams.projectId.trim()
      ? rpcParams.projectId.trim()
      : undefined;
  if (explicitId) return explicitId;

  const projectHint =
    typeof rpcParams.project === "string" && rpcParams.project.trim()
      ? rpcParams.project.trim()
      : undefined;
  const cwdHint =
    typeof rpcParams.cwd === "string" && rpcParams.cwd.trim()
      ? rpcParams.cwd.trim()
      : undefined;

  if (typeof client.machineProjects === "function") {
    const projects = await client.machineProjects().catch(() => []);
    if (projectHint) {
      const matched = projects.find(
        (p) =>
          p.projectId === projectHint ||
          p.name.toLowerCase() === projectHint.toLowerCase() ||
          p.path === projectHint,
      );
      if (matched) return matched.projectId;
      throw new Error(`Requested project '${projectHint}' was not found on this machine.`);
    }
    if (cwdHint) {
      const matched = projects.find((p) => cwdHint === p.path || cwdHint.startsWith(`${p.path}/`));
      if (matched) return matched.projectId;
    }
    if (projects.length === 1) {
      return projects[0]!.projectId;
    }
  }
  return undefined;
}

async function handleFleetRpc(params: Params): Promise<unknown> {
  const targetToken = typeof params.targetToken === "string" ? params.targetToken : "";
  const method = typeof params.method === "string" ? params.method : "";
  const rpcParams =
    params.params && typeof params.params === "object"
      ? (params.params as Params)
      : {};
  if (!targetToken || !method) {
    throw new Error("targetToken and method are required for fleet RPC.");
  }

  const { client, kind } = resolveTargetClient(targetToken);

  if (method === "lifecycle.resources") {
    const res = await runtimeResources(client);
    return res ?? {};
  }

  if (
    method === "machine.sessions.create" ||
    method === "cloud.sessions.create" ||
    method === "session.create"
  ) {
    const projectId = kind === "machine" ? await resolveMachineProjectId(client, rpcParams) : undefined;
    const workspaceMode = typeof rpcParams.workspaceMode === "string" ? rpcParams.workspaceMode : "";
    const useWorktree =
      typeof rpcParams.useWorktree === "boolean"
        ? rpcParams.useWorktree
        : workspaceMode === "branch";
    const title =
      typeof rpcParams.title === "string" && rpcParams.title.trim()
        ? rpcParams.title.trim()
        : typeof rpcParams.workerName === "string" && rpcParams.workerName.trim()
          ? `@${rpcParams.workerName.trim()}`
          : undefined;
    const asked = Date.now();
    const created = await client.createAgentTab({
      agent: String(rpcParams.agent ?? "claude"),
      ...(typeof rpcParams.model === "string" && rpcParams.model ? { model: rpcParams.model } : {}),
      ...(typeof rpcParams.effort === "string" && rpcParams.effort ? { effort: rpcParams.effort } : {}),
      // Without it the device starts the agent in its own default, which asks for nothing.
      ...(typeof rpcParams.mode === "string" && rpcParams.mode ? { mode: rpcParams.mode } : {}),
      ...(title ? { title } : {}),
      ...(typeof rpcParams.prompt === "string" && rpcParams.prompt ? { prompt: rpcParams.prompt } : {}),
      useWorktree,
      ...(projectId ? { projectId } : {}),
      ...(typeof rpcParams.baseRef === "string" && rpcParams.baseRef ? { baseRef: rpcParams.baseRef } : {}),
      ...(typeof rpcParams.cwd === "string" && rpcParams.cwd && client.hasCapability("session-cwd/1")
        ? { cwd: rpcParams.cwd }
        : {}),
    });
    // The runtime takes this worker for failed: the session made for it would run, or stay, with no swarm.
    const late = Date.now() - asked >= CREATE_WAIT_MS;
    if (created.startError || late) {
      if (created.sessionId) await client.closeAgentTab(created.sessionId, created.tabId).catch(() => undefined);
      throw new Error(created.startError ? String(created.startError) : "The device took too long to start the worker, so it was stopped again.");
    }
    if (created.sessionId && created.tabId) {
      followRemoteWorker(client, targetToken, created.sessionId, created.tabId, { fresh: true });
    }
    return {
      sessionId: created.sessionId,
      tabId: created.tabId,
      worktreePath: (created.session as { cwd?: string } | undefined)?.cwd ?? null,
    };
  }

  if (method === "machine.send" || method === "cloud.send" || method === "session.send") {
    const sessionId = String(rpcParams.sessionId ?? "");
    const tabId = String(rpcParams.tabId ?? "");
    const text = String(rpcParams.prompt ?? rpcParams.text ?? "");
    const requestId = `fleet-${crypto.randomUUID().replace(/-/g, "")}`;
    followRemoteWorker(client, targetToken, sessionId, tabId);
    // A swarm's message to its member there, never a person's own.
    return client.mutate("session.send", { sessionId, tabId, text, fromAgent: true }, requestId);
  }

  if (method === "machine.stop" || method === "cloud.stop" || method === "session.close") {
    const sessionId = String(rpcParams.sessionId ?? "");
    const tabId = typeof rpcParams.tabId === "string" ? rpcParams.tabId : undefined;
    if (tabId) {
      const key = workerKey(targetToken, sessionId, tabId);
      unfollow(key);
      keepReportedSeq(key, null);
    }
    return client.closeAgentTab(sessionId, tabId, Boolean(rpcParams.remove));
  }

  if (method === "session.configure") {
    const sessionId = String(rpcParams.sessionId ?? "");
    const tabId = String(rpcParams.tabId ?? "");
    return client.configureAgentTab({
      sessionId,
      tabId,
      ...(typeof rpcParams.model === "string" && rpcParams.model ? { model: rpcParams.model } : {}),
      ...(typeof rpcParams.effort === "string" && rpcParams.effort ? { effort: rpcParams.effort } : {}),
    });
  }

  if (method === "machine.tabs.status" || method === "cloud.tabs.status" || method === "session.get") {
    const sessionId = String(rpcParams.sessionId ?? "");
    const tabId = String(rpcParams.tabId ?? "");
    const tabs = await client.listAgentTabs();
    const matched = tabs.find((t) => t.sessionId === sessionId && t.tabId === tabId);
    const busy = matched ? matched.status === "in_progress" : false;
    return {
      sessionId,
      tabId,
      busy,
      status: matched?.status ?? "idle",
    };
  }

  throw new Error(`Unsupported fleet RPC method '${method}'.`);
}

export async function answerFleetControl(
  action: string,
  params: Params = {},
): Promise<{ ok: true; result: unknown } | { ok: false; error: { code: string; message: string; recovery: null } }> {
  try {
    if (action === "candidates") {
      const preview = await buildClientFallbackPreview({ excludeTargets: ["local"] });
      const remoteCandidates = preview.candidates
        .filter((c) => c.kind !== "local")
        .map((c) => ({
          hostId: c.hostId,
          targetToken: c.targetToken,
          kind: c.kind,
          label: c.label,
          online: c.online,
          route: c.route,
          ...(typeof c.cores === "number" ? { cores: c.cores } : {}),
          ...(typeof c.cpuUsage === "number" ? { cpuUsage: c.cpuUsage } : {}),
          ...(typeof c.memTotalBytes === "number" ? { memTotalBytes: c.memTotalBytes } : {}),
          ...(typeof c.memAvailableBytes === "number" ? { memAvailableBytes: c.memAvailableBytes } : {}),
          activeTurns: c.activeTurns,
          availableAgents: c.availableAgents,
          ...(typeof c.observedAtMs === "number" ? { observedAtMs: c.observedAtMs } : {}),
          weight: typeof c.weight === "number" ? c.weight : 1.0,
        }));
      return { ok: true, result: remoteCandidates };
    }
    if (action === "rpc") {
      return { ok: true, result: await handleFleetRpc(params) };
    }
    return {
      ok: false,
      error: { code: "fleet_unsupported", message: `Unknown fleet control action '${action}'.`, recovery: null },
    };
  } catch (raw) {
    return {
      ok: false,
      error: {
        code: "fleet_error",
        message: raw instanceof Error && raw.message ? raw.message : String(raw),
        recovery: null,
      },
    };
  }
}

/** How long the runtime waits for a device to create a worker (`RPC_TIMEOUT` of its relay). */
const CREATE_WAIT_MS = 120_000;

const DEVICE_CHECK_MS = 1_000;
const DEVICE_CHECKS = 15;

/** Follow the workers of a device each time it connects. */
function watchWorkerDevices() {
  let connected = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let checksLeft = 0;
  let following = followRemoteWorkers();
  const check = () => {
    timer = null;
    const now = new Set<string>();
    for (const token of workerDevices) {
      try {
        resolveTargetClient(token);
        now.add(token);
      } catch {
        // Away.
      }
    }
    const back = [...now].some((token) => !connected.has(token));
    connected = now;
    if (back) following = following.then(followRemoteWorkers).catch(() => undefined);
    // A store can hear of the link before its client says it is connected: look again for a while.
    if (now.size < workerDevices.size && checksLeft > 0) {
      checksLeft -= 1;
      timer = setTimeout(check, DEVICE_CHECK_MS);
    }
  };
  const changed = () => {
    checksLeft = DEVICE_CHECKS;
    followFailures = 0;
    if (timer) clearTimeout(timer);
    timer = setTimeout(check, 0);
  };
  subscribeMachineConnections(changed);
  subscribeCloudConnections(changed);
  void following.then(changed, changed);
}

let booted: Promise<void> | null = null;
export function bootFleetControl(): Promise<void> {
  return (booted ??= (async () => {
    try {
      await listen<FleetControlRequest>(FLEET_CONTROL_REQUEST_EVENT, (event) => {
        const { id, action, params } = event.payload;
        void answerFleetControl(action, params ?? {}).then((result) =>
          invoke("fleet_control_reply", { id, result }).catch(() => undefined),
        );
      });
      watchWorkerDevices();
    } catch {
      /* outside a webview */
    }
  })());
}
