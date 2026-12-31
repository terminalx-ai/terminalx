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
import { invoke, type CloudWorkspaceListItem } from "@/lib/api";
import { findCloudWorkspace, getCloudCatalog } from "@/lib/cloudCatalog";
import { connectedCloudClient, retainCloudConnection, subscribeCloudConnections, waitCloudConnected, type CloudLease, type CloudTarget } from "@/lib/cloudConnections";
import { isArchived } from "@/lib/cloudLifecycle";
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
  /** Asks its device again about a turn that may be cut off, unless that is being asked. */
  watchLost: () => void;
  /** Resolves once a cut-off turn known by now is on the board, so that it is told before the next message goes. */
  tellLost: () => Promise<void>;
  /** Its last report is on the board and it was given nothing since: its VM need not be held. */
  told?: boolean;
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
/** The same when the agent went away during the turn, as when its device restarts: its chat stays and takes the next message. */
const CUT_OFF_REPORT = "@coordinator My turn was cut off before it finished: my agent on the device no longer runs. Send me a message and I go on.";
/** When a device is asked again whether the agent of an open turn still runs. It may not answer yet, or not know. */
const ASK_AGAIN_MS = [1_000, 3_000, 10_000, 30_000];
/** How long a message waits for that answer and for the report. */
const TELL_FIRST_MS = 3_000;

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

interface Reached {
  client: WorkspaceRpcClient;
  kind: "machine" | "cloud";
}

/** The part of a VM's token after `cloud:`; null for any other token. */
function vmPart(targetToken: string): string | null {
  const token = targetToken.trim();
  return token.startsWith("cloud:") ? token.slice("cloud:".length).trim() || null : null;
}

/**
 * The cloud VM a token names: `cloud:<org>:<id>`, or `cloud:<name>`, which is how the runtime writes the
 * `cloud-vm:<name>` a person or an agent types. A name must be that of one VM only. Null for any other token.
 */
function vmOf(targetToken: string): { target: CloudTarget; item: CloudWorkspaceListItem | null } | null {
  const part = vmPart(targetToken);
  if (!part) return null;
  const catalog = getCloudCatalog();
  const [orgId, workspaceId] = part.split(":");
  if (orgId && workspaceId) return { target: { orgId, workspaceId }, item: findCloudWorkspace(catalog, orgId, workspaceId) };
  const open = Object.values(catalog.orgs).flatMap((org) => org.workspaces).filter(({ workspace }) => !isArchived(workspace) && workspace.state !== "destroyed");
  const byId = open.filter(({ workspace }) => workspace.id === part);
  const named = byId.length ? byId : open.filter(({ workspace }) => workspace.name.trim().toLowerCase() === part.toLowerCase());
  if (named.length > 1) throw new Error(`Several cloud VMs are called "${part}". Rename one on the Cloud VMs page, then add the worker again.`);
  const item = named[0];
  if (!item) throw new Error(`There is no cloud VM called "${part}". The Cloud VMs page lists their names.`);
  return { target: { orgId: item.workspace.orgId, workspaceId: item.workspace.id }, item };
}

function resolveTargetClient(targetToken: string): Reached {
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
      throw new Error(`${matched.name} is not connected. Check that it is on and that TerminalX runs there.`);
    }
    throw new Error(`No machine called "${hostId}" is paired with this computer.`);
  }

  const vm = vmOf(trimmed);
  if (vm) {
    const client = connectedCloudClient(cloudWorkspaceKey(vm.target.orgId, vm.target.workspaceId));
    if (client && client.connection.state === "connected") {
      return { client, kind: "cloud" };
    }
    throw new Error(`${deviceName(trimmed)} is not connected.`);
  }

  throw new Error(`Unsupported remote fleet target '${trimmed}'.`);
}

/** The VM is stopped: only somebody who starts it, and with that its bill, can change that. */
class VmAsleep extends Error {}

/** How long a running VM has to answer when no page has it open. */
const VM_CONNECT_MS = 15_000;

/**
 * [`resolveTargetClient`], which also opens a connection to a running VM no page has open. It never wakes one that
 * sleeps: that starts its bill. `done` gives the connection back.
 */
async function reachTarget(targetToken: string): Promise<Reached & { done(): void }> {
  const vm = vmOf(targetToken);
  if (!vm || connectedCloudClient(cloudWorkspaceKey(vm.target.orgId, vm.target.workspaceId))?.connection.state === "connected") {
    return { ...resolveTargetClient(targetToken), done: () => undefined };
  }
  const name = deviceName(targetToken);
  let lease: CloudLease | null = null;
  try {
    lease = await retainCloudConnection(vm.target, "connect");
    return { client: await waitCloudConnected(lease, VM_CONNECT_MS, { stoppedIsError: true }), kind: "cloud", done: lease.release };
  } catch (error) {
    lease?.release();
    const why = error instanceof Error ? error.message : "";
    if (why === "cloud_workspace_stopped") throw new VmAsleep(`${name} is asleep. Wake it on the Cloud VMs page, then try again.`);
    if (why === "cloud_runtime_update_required") throw new Error(`TerminalX on ${name} is too old for this computer. Update it on the Cloud VMs page.`);
    throw new Error(`${name} does not answer. Try again in a moment.`);
  }
}

/**
 * A page that shows a VM holds its connection, and it closes soon after the page does. A paired machine stays
 * connected. So while a worker on a VM owes its swarm a report, this window holds the VM's connection itself, or the
 * report, a cut-off turn or a question there would reach nobody. Only so long: a held connection keeps the VM awake,
 * which costs compute, as its running turn does anyway.
 */
interface Hold {
  lease: CloudLease | null;
  quiet: ReturnType<typeof setTimeout> | undefined;
}
const holds = new Map<string, Hold>();
/** A VM lets go of a turn that is silent for an hour, so that one that hangs does not keep it awake for ever. So does this window. */
const HOLD_QUIET_MS = 60 * 60 * 1000;

function letVmGo(key: string) {
  const hold = holds.get(key);
  if (!hold) return;
  holds.delete(key);
  clearTimeout(hold.quiet);
  hold.lease?.release();
}

/** Something was heard of the worker: its hour begins again. */
function stillHolding(key: string) {
  const hold = holds.get(key);
  if (!hold) return;
  clearTimeout(hold.quiet);
  hold.quiet = setTimeout(() => {
    // Of a VM that sleeps, a hold costs nothing, and hears when somebody starts it.
    if (hold.lease?.state().state === "suspended") stillHolding(key);
    else letVmGo(key);
  }, HOLD_QUIET_MS);
}

function holdVm(key: string, targetToken: string) {
  if (!vmPart(targetToken)) return;
  const follower = followed.get(key);
  if (follower) follower.told = false;
  // Signed out, or closed for good, since: that one brings nothing back.
  if (holds.get(key)?.lease?.ended()) letVmGo(key);
  if (holds.has(key)) {
    stillHolding(key);
    return;
  }
  let vm: ReturnType<typeof vmOf>;
  try {
    vm = vmOf(targetToken);
  } catch {
    // Its name is not in the list, or not yet: the list may still be on its way.
    followSoon();
    return;
  }
  if (!vm) return;
  const hold: Hold = { lease: null, quiet: undefined };
  holds.set(key, hold);
  stillHolding(key);
  void retainCloudConnection(vm.target, "connect").then(
    (lease) => {
      if (holds.get(key) === hold) hold.lease = lease;
      else lease.release();
    },
    () => {
      if (holds.get(key) !== hold) return;
      letVmGo(key);
      followSoon();
    },
  );
}

interface TurnEnd {
  type?: string;
  text?: string;
  status?: string;
  finalText?: string;
  detail?: string;
  error?: string;
  /** Of a `recovery`: why the turn stopped. */
  kind?: string | null;
  /** Of a `user_message`: it waits for the turn's end. */
  queued?: boolean;
  cutOff?: boolean;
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
  const already = followed.get(key);
  if (already?.client === client) {
    already.watchLost();
    return;
  }
  unfollow(key);
  const entry: Followed = { client, detach: null, watchLost: () => undefined, tellLost: async () => undefined };
  followed.set(key, entry);
  if (known.fresh) keepReportedSeq(key, 0);

  let reported: number | undefined = reportedSeqs()[key];
  let newest = 0;
  let missed: (() => void) | null = null;
  let text = "";
  let turnEnded = false;
  let turnOpen = false;
  /** The seq of the line that says the open turn may have lost its agent, until that turn ends or is told as cut off. */
  let lostAt: number | null = null;
  /** It was found in a first replay, so it is behind what counts as reported by now. */
  let lostInPast = false;
  let watching: number | null = null;
  let asked = false;
  let sending: Promise<unknown> = Promise.resolve();

  const turnCompleted = (seq: number, payload: TurnEnd) => {
    const said = payload.finalText?.trim() || text;
    text = "";
    turnOpen = false;
    lostAt = null;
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

  const reportCutOff = (seq: number) => {
    lostAt = null;
    turnOpen = false;
    const end: TurnEnd = { status: "aborted", cutOff: true };
    if (lostInPast) reportTurn(seq, end, "");
    else turnCompleted(seq, end);
    // Its tab stays "waiting", so no change of status asks for what was kept for it meanwhile.
    void sending.then(resumeRemoteWorkers);
  };

  // The same line comes while an agent only lost its connection, or is silent, and goes on. Only when none runs for
  // the tab any more is the turn over, and no end of it will come.
  const askIfCutOff = async (seq: number) => {
    const tab = await client.listAgentTabs().then((tabs) => tabs.find((t) => t.sessionId === sessionId && t.tabId === tabId), () => undefined);
    if (tab?.process === "exited" && lostAt === seq && followed.get(key) === entry) reportCutOff(seq);
  };

  const watchLost = async () => {
    const seq = lostAt;
    if (seq === null || watching === seq) return;
    watching = seq;
    await askIfCutOff(seq);
    for (const wait of ASK_AGAIN_MS) {
      if (lostAt !== seq || followed.get(key) !== entry) break;
      await new Promise((resolve) => setTimeout(resolve, wait));
      if (lostAt === seq && followed.get(key) === entry) await askIfCutOff(seq);
    }
    if (watching === seq) watching = null;
  };
  entry.watchLost = () => void watchLost();
  entry.tellLost = async () => {
    const told = (lostAt !== null && reported !== undefined ? askIfCutOff(lostAt) : Promise.resolve()).then(() => sending);
    // Not without end: the runtime that takes the report may itself wait for this message to go.
    await Promise.race([told, new Promise((resolve) => setTimeout(resolve, TELL_FIRST_MS))]);
  };

  const reportTurn = (seq: number, payload: TurnEnd, said: string) => {
    turnEnded = true;
    const status = payload.status ?? "ok";
    // Stopped by a person there, or cut off by the device: not a failure, and what it had said
    // is not its report. The coordinator is told, or it would wait for one.
    const stopped = status === "aborted";
    const failed = status !== "ok" && !stopped;
    const summary = payload.cutOff ? CUT_OFF_REPORT : stopped ? STOPPED_REPORT : boundedReport(said) || null;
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
        // Told, and at nothing new: the VM may sleep again.
        if (!turnOpen) {
          entry.told = true;
          letVmGo(key);
        }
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
        const event = rawEvent as { seq?: number; subagent?: unknown; payload?: TurnEnd } | null;
        const payload = event?.payload;
        if (typeof event?.seq === "number") newest = Math.max(newest, event.seq);
        if (!payload || typeof payload !== "object") return;
        stillHolding(key);
        if (payload.type === "turn_started") {
          text = "";
          missed = null;
          // Also one a person started there: its end is reported as well. Not one of the past, in a replay.
          if (reported !== undefined && typeof event?.seq === "number" && event.seq > reported) holdVm(key, targetToken);
        }
        if (payload.type === "turn_started" || (payload.type === "user_message" && !payload.queued)) turnOpen = true;
        // Taken back, or another turn begins: the worker is at work, so nobody waits for it in vain. A wrong "I was cut
        // off" would be worse than a missing one.
        if (payload.type === "turn_started" || (payload.type === "recovery" && !payload.kind)) lostAt = null;
        // A device that restarts during a turn cannot write the turn's end. It leaves this, and nothing else comes. Its
        // kind is no guide: it says what the turn was at, such as a question that lapsed.
        if (payload.type === "recovery" && payload.kind && turnOpen && !event?.subagent && typeof event?.seq === "number") {
          if (reported !== undefined && event.seq <= reported) {
            turnOpen = false;
            lostAt = null;
            return;
          }
          lostAt = event.seq;
          lostInPast = reported === undefined;
          if (lostInPast) missed = () => void watchLost();
          else void watchLost();
          return;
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
          else {
            keepReportedSeq(key, newest);
            if (lostAt !== null) turnOpen = false;
            lostAt = null;
          }
        },
        // A message that came during the turn, or while the worker waited for an answer, waits until
        // the tab is free, which can be after the turn's end.
        onStatus: (change) => {
          if (change.status === "waiting") asked = true;
          if (change.status === "in_progress" || change.status === "waiting" || !(turnEnded || asked)) return;
          turnEnded = false;
          asked = false;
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
    const snapshot = await getSwarmSnapshot(swarm.swarmId, undefined, { withMessages: false }).catch(() => {
      followSoon();
      return null;
    });
    for (const worker of snapshot?.workers ?? []) {
      const token = memberTargetToken(worker.machineTarget);
      if (!token) continue;
      remote = true;
      workerDevices.add(token);
      if (worker.state === "killed") {
        if (worker.sessionId && worker.tabId) letVmGo(workerKey(token, worker.sessionId, worker.tabId));
        continue;
      }
      if (!worker.sessionId || !worker.tabId) {
        // Being started: its first turn can end before its swarm has its tab.
        followSoon();
        continue;
      }
      // At work when this window last knew: its report is still to come, or came while nobody listened.
      // Not when it has just reported: this list can be older than that, and would keep its VM awake for nothing.
      const key = workerKey(token, worker.sessionId, worker.tabId);
      if (worker.state === "working" && !followed.get(key)?.told) holdVm(key, token);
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

/** The name a person knows a device by. */
function deviceName(targetToken: string): string {
  const host = /^(?:machine|ssh):(.+)$/.exec(targetToken.trim())?.[1];
  if (!host) {
    try {
      return vmOf(targetToken)?.item?.workspace.name.trim() || "The cloud VM";
    } catch {
      return "The cloud VM";
    }
  }
  return getMachineConnections().machines.find((machine) => machine.machineId === host)?.name ?? host;
}

/** Whether `path` is `folder` or in it, on a machine with either kind of path. */
function isWithin(path: string, folder: string): boolean {
  const root = folder.replace(/[\\/]+$/, "");
  return path === root || path.startsWith(`${root}/`) || path.startsWith(`${root}\\`);
}

/** Older machines cannot start a worker in a folder: it would start elsewhere, and nobody would know. */
async function refuseDroppedFolder(client: WorkspaceRpcClient, targetToken: string, cwd: string, projectId: string | undefined): Promise<void> {
  if (client.hasCapability("session-cwd/1")) return;
  const projects = typeof client.machineProjects === "function" ? await client.machineProjects().catch(() => []) : [];
  const own = projects.find((project) => project.projectId === projectId)?.path;
  // The project's own folder is where it starts anyway.
  if (own && isWithin(cwd, own) && isWithin(own, cwd)) return;
  const name = deviceName(targetToken);
  throw new Error(`${name} cannot start a worker in ${cwd}: its TerminalX is too old for that. Update TerminalX on ${name}, or leave the folder out.`);
}

/** What only repeats an earlier failure of the same request: the machine keeps those for a day. */
function repeatsOldFailure(error: unknown): boolean {
  const { code, data } = (error ?? {}) as { code?: unknown; data?: { reason?: unknown } };
  return code === "outcome_unknown" || code === "internal" || (code === "conflict" && data?.reason === "id-reused");
}

/** Messages to workers that still wait for the machine's answer, by request id. */
const sendingMessages = new Map<string, Promise<unknown>>();
const newMessageId = () => `fleet-${crypto.randomUUID().replace(/-/g, "")}`;

/**
 * Send a swarm's message to its worker. The runtime names it by its place on the board, so that
 * one it sends again, because no answer came, is known to the machine and not typed twice. A
 * machine too old to know it takes it as new, as before. Losing one is worse than sending one
 * twice: when the machine answers with a failure it kept, the message goes out as a new one.
 */
function sendToWorker(client: WorkspaceRpcClient, params: { sessionId: string; tabId: string; text: string }, requestId: string): Promise<unknown> {
  const pending = sendingMessages.get(requestId);
  if (pending) return pending;
  // A swarm's message to its member there, never a person's own.
  const send = (id: string) => client.mutate("session.send", { ...params, fromAgent: true }, id);
  const sent = send(requestId)
    .catch((error: unknown) => {
      if (repeatsOldFailure(error)) return send(newMessageId());
      throw error;
    })
    .finally(() => sendingMessages.delete(requestId));
  sendingMessages.set(requestId, sent);
  return sent;
}

async function resolveMachineProjectId(
  client: WorkspaceRpcClient,
  targetToken: string,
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
    const projects = await client.machineProjects();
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
      const matched = projects.find((p) => isWithin(cwdHint, p.path));
      if (matched) return matched.projectId;
    }
    if (projects.length === 1) {
      return projects[0]!.projectId;
    }
    if (projects.length > 1) {
      throw new Error(`${deviceName(targetToken)} has several projects. Say which one the worker is for: ${projects.map((p) => p.name).join(", ")}.`);
    }
  }
  return undefined;
}

/** The last part of a path, or of `owner/name`. */
const lastPart = (path: string) => path.trim().replace(/[\\/]+$/, "").split(/[\\/]/).pop()!.replace(/\.git$/i, "").toLowerCase();

/**
 * The checkout on a VM that a worker's project names. A VM has no list of projects as a machine has, only the
 * repositories it was made from. Without this the project was dropped, and the worker began in the VM's own folder
 * with nobody told. Undefined: that folder is the right one, or the server does not say what the VM holds.
 */
function vmCheckout(client: WorkspaceRpcClient, targetToken: string, project: string): { identity: string; directory: string } | undefined {
  const workspace = vmOf(targetToken)?.item?.workspace;
  const repositories = workspace?.repositories;
  if (!project || !workspace || !repositories) return undefined;
  if (project.toLowerCase() === workspace.name.trim().toLowerCase()) return undefined;
  const nameOf = (repository: (typeof repositories)[number]) => repository.fullName ?? repository.identity ?? "";
  const known = repositories.filter((repository) => nameOf(repository));
  const same = (a: string | null) => !!a && a.toLowerCase() === project.toLowerCase();
  const exact = known.filter((repository) => same(repository.fullName) || same(repository.identity));
  const matches = exact.length ? exact : known.filter((repository) => lastPart(nameOf(repository)) === lastPart(project));
  const name = deviceName(targetToken);
  if (matches.length !== 1) {
    const has = known.length ? `It has ${known.map(nameOf).join(", ")}.` : "It has no repository.";
    throw new Error(`${name} ${matches.length ? "has several projects called" : "does not have the project"} "${project}". ${has}`);
  }
  // The only one is where a session on the VM starts anyway.
  if (repositories.length === 1) return undefined;
  const { identity, targetDirectory } = matches[0]!;
  if (identity && targetDirectory && client.hasCapability("session-repository/1")) return { identity, directory: targetDirectory };
  if (matches[0]!.primary) return undefined;
  throw new Error(`${name} cannot start a worker in ${nameOf(matches[0]!)} from here. Start a chat for it on the VM instead.`);
}

const isStatus = (method: string) => method === "machine.tabs.status" || method === "cloud.tabs.status" || method === "session.get";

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

  const asked = Date.now();
  let reached: Awaited<ReturnType<typeof reachTarget>>;
  try {
    reached = await reachTarget(targetToken);
  } catch (error) {
    if (!(error instanceof VmAsleep) || !isStatus(method)) throw error;
    const sessionId = String(rpcParams.sessionId ?? "");
    const tabId = String(rpcParams.tabId ?? "");
    // Asked because a message waits for this worker. Held, the VM is heard when somebody starts it, and the message goes.
    if (sessionId && tabId) {
      workerDevices.add(targetToken);
      holdVm(workerKey(targetToken, sessionId, tabId), targetToken);
    }
    return { sessionId, tabId, busy: true, gone: false, asleep: true, status: "idle" };
  }
  const { client, kind, done } = reached;
  try {
    return await runFleetRpc(client, kind, targetToken, method, rpcParams, asked);
  } finally {
    done();
  }
}

async function runFleetRpc(client: WorkspaceRpcClient, kind: Reached["kind"], targetToken: string, method: string, rpcParams: Params, asked: number): Promise<unknown> {
  if (method === "lifecycle.resources") {
    const res = await runtimeResources(client);
    return res ?? {};
  }

  if (
    method === "machine.sessions.create" ||
    method === "cloud.sessions.create" ||
    method === "session.create"
  ) {
    const projectId = kind === "machine" ? await resolveMachineProjectId(client, targetToken, rpcParams) : undefined;
    const cwd = typeof rpcParams.cwd === "string" ? rpcParams.cwd.trim() : "";
    if (cwd) await refuseDroppedFolder(client, targetToken, cwd, projectId);
    // A folder says where by itself.
    const repository = kind === "cloud" && !cwd && typeof rpcParams.project === "string" ? vmCheckout(client, targetToken, rpcParams.project.trim()) : undefined;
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
      ...(repository ? { repository } : {}),
      ...(typeof rpcParams.baseRef === "string" && rpcParams.baseRef ? { baseRef: rpcParams.baseRef } : {}),
      ...(cwd && client.hasCapability("session-cwd/1") ? { cwd } : {}),
    });
    // The runtime takes this worker for failed: the session made for it would run, or stay, with no swarm.
    const late = Date.now() - asked >= CREATE_WAIT_MS;
    if (created.startError || late) {
      if (created.sessionId) await client.closeAgentTab(created.sessionId, created.tabId).catch(() => undefined);
      throw new Error(created.startError ? String(created.startError) : "The device took too long to start the worker, so it was stopped again.");
    }
    if (created.sessionId && created.tabId) {
      holdVm(workerKey(targetToken, created.sessionId, created.tabId), targetToken);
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
    followRemoteWorker(client, targetToken, sessionId, tabId);
    await followed.get(workerKey(targetToken, sessionId, tabId))?.tellLost();
    // From here its answer is owed.
    holdVm(workerKey(targetToken, sessionId, tabId), targetToken);
    return sendToWorker(client, { sessionId, tabId, text }, typeof rpcParams.requestId === "string" && rpcParams.requestId ? rpcParams.requestId : newMessageId());
  }

  if (method === "machine.stop" || method === "cloud.stop" || method === "session.close") {
    const sessionId = String(rpcParams.sessionId ?? "");
    const tabId = typeof rpcParams.tabId === "string" ? rpcParams.tabId : undefined;
    if (tabId) {
      const key = workerKey(targetToken, sessionId, tabId);
      unfollow(key);
      letVmGo(key);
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

  if (isStatus(method)) {
    const sessionId = String(rpcParams.sessionId ?? "");
    const tabId = String(rpcParams.tabId ?? "");
    const tabs = await client.listAgentTabs();
    const matched = tabs.find((t) => t.sessionId === sessionId && t.tabId === tabId);
    // Waiting for an answer is busy too, as on this computer: a message would land in the question.
    // A tab whose agent is gone waits as well, with nothing asked: there the next message starts it again, as on this computer.
    const nothingAsked = matched?.process === "exited" && !matched.pendingPermissions?.length;
    const busy = matched ? matched.status === "in_progress" || (matched.status === "waiting" && !nothingAsked) : false;
    return {
      sessionId,
      tabId,
      busy,
      // Closed there, or in a project it no longer shares: no message can reach it.
      gone: !matched,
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
