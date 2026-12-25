import { useSyncExternalStore } from "react";
import { WorkspaceRpcError, type Activation, type WorkspaceConnectionState, type WorkspaceRpcClient } from "@terminalx/portable/workspace";
import { hasWorkspaceConnection, workspaceConnection, type CloudWorkspaceConnection } from "@/lib/api";
import { WORKSPACE_NOT_REACHABLE } from "@/lib/cloudAgentApi";
import { detachCloudTerminals } from "@/lib/cloudTerminals";
import { cloudWorkspaceKey } from "@/types/target";

/**
 * The cloud connection manager (PRO-23 CS-7): the one owner of live
 * connections to cloud workspaces. Every surface that needs a workspace's
 * runtime (the session view, the sidebar's session list, the new-session
 * flow, a row menu) retains a lease here and releases it when done.
 *
 * - **Reference counted.** One connection per workspace, however many
 *   surfaces hold it. The strongest activation asked for wins, and only
 *   `wake` (an interactive action) ever resumes stopped compute.
 * - **One wake.** Concurrent wakes of one workspace share a single flight:
 *   one attach (or activation) with `wake`, whatever number of surfaces ask.
 * - **Idle close.** A connection nobody holds closes 5 minutes after the
 *   last release; retaining it again in time keeps it.
 * - **At most 4.** Opening a fifth closes the least recently used one that
 *   nobody holds; held connections (`refs > 0`) and the selected one are never evicted.
 * - **Looking never costs money.** Nothing here runs on render: a lease is
 *   taken only when a surface asks for one.
 * - **Follows the workspace back.** A connection whose workspace stopped is
 *   parked: its supervisor waits for an interactive wake and reads nothing.
 *   When the workspace list says the machine runs again (someone else woke
 *   it, or it was resumed from another surface), a held connection's
 *   supervisor is told to open again with `connect`, never `wake`: the same
 *   connection comes up, so nothing that shows it is torn down (#1288). One
 *   whose attach failed is attached fresh; one nobody holds is closed, so the
 *   next lease attaches fresh. A lease follows its workspace through that:
 *   `current()` and `state()` are the connection of now.
 */

export const IDLE_CLOSE_MS = 5 * 60 * 1000;
export const MAX_CONNECTIONS = 4;
/** Attaching again after an attach that did not connect waits this long, doubling up to the ceiling. */
export const REATTACH_FIRST_MS = 1_000;
export const REATTACH_MAX_MS = 30_000;
/** How long a connection that reads connected has to answer before it is taken for dead. */
export const PROBE_WITHIN_MS = 8_000;

export interface CloudTarget {
  orgId: string;
  workspaceId: string;
}

export type LeaseActivation = Extract<Activation, "connect" | "wake">;

export interface CloudLease {
  key: string;
  connection: CloudWorkspaceConnection;
  client: WorkspaceRpcClient;
  /**
   * The workspace's connection now. It is replaced when the workspace stopped
   * and came back, so a surface that stays open reads this (with
   * `subscribeCloudConnections`) instead of keeping `connection`. Null while
   * a new one opens, and once the connection was closed for good.
   */
  current(): CloudWorkspaceConnection | null;
  /** The transport state of `current()`: never `connected` for a connection that was closed or replaced. */
  state(): WorkspaceConnectionState;
  /** The connection was closed for good (deleted, signed out, access refused): nothing will come back on this lease. */
  ended(): boolean;
  /** Give the lease back; the connection closes after `IDLE_CLOSE_MS` once no lease holds it. Idempotent. */
  release(): void;
}

/** What a workspace's connection looks like to the rows. */
export interface CloudConnectionInfo {
  state: WorkspaceConnectionState["state"];
  /** Capabilities the runtime granted on its last connect; kept while reconnecting. */
  capabilities: string[] | null;
  authority: "manage" | "participate" | null;
  refs: number;
  waking: boolean;
  /** Raised to `wake` since it was opened: an interactive action asked for compute. */
  woke: boolean;
  /** Attached again because its workspace came back (or its attach failed), and not connected yet. */
  reattaching: boolean;
  /** How many times it connected, reconnects and new attachments included: what was read before may be stale after each. */
  connects: number;
}

/** What the workspace list says about a workspace's machine. */
export interface CloudWorkspaceListed {
  /** Ready, with no stop, archive or delete in flight. */
  running: boolean;
  /**
   * Not running yet but on its way up (provisioned, or resumed). Such a list
   * says nothing about a connection being stale: a runtime that just came up
   * may still read so for a moment.
   */
  starting?: boolean;
  /** Which resume failed (`failedStart`), when the last one did and nothing has started since. */
  failedStart?: string | null;
  /**
   * In a state that can be opened at all: not needing attention, not
   * deleted. A connection parked as unavailable opens again on such a list,
   * stopped or coming up as well as running (#1582).
   */
  reachable?: boolean;
  /** When that list was asked for (ms): only a list asked for after a connection stopped can say it runs again. */
  at: number;
}

interface Entry {
  key: string;
  target: CloudTarget;
  refs: number;
  /** The connection being opened or held. */
  pending: Promise<CloudWorkspaceConnection> | null;
  connection: CloudWorkspaceConnection | null;
  activation: LeaseActivation | null;
  lastUsed: number;
  idle: ReturnType<typeof setTimeout> | null;
  wake: Promise<void> | null;
  unwatch: (() => void) | null;
  info: CloudConnectionInfo;
  /** The transport state of `connection`, as its client last reported it. */
  state: WorkspaceConnectionState;
  /** When the transport said the workspace is stopped (its supervisor waits for a wake from then on). */
  parkedAt: number | null;
  /** When it last connected. */
  connectedAt: number | null;
  /** The last list that said the machine is not running was asked for then. */
  downAt: number | null;
  listed: CloudWorkspaceListed | null;
  /** The connection being asked whether it still answers (it read connected through a stop). */
  probing: CloudWorkspaceConnection | null;
  /** A fresh attach waiting for its turn. */
  retry: ReturnType<typeof setTimeout> | null;
  /** No fresh attach before this, and how long the next one waits after it. */
  retryAt: number;
  retryDelay: number;
  /** The failed start the list already had when this wake began. */
  failedBefore: string | null;
  /** When this wake began. */
  wokeAt: number;
  /** The start this wake asked for failed, until the machine starts or runs again. */
  startFailed: CloudStartFailed | null;
}

type ConnectedListener = (target: CloudTarget, client: WorkspaceRpcClient) => void | (() => void);

const entries = new Map<string, Entry>();
/** The failed start last listed for each workspace, held or not: a wake fails only by a later one. */
const failedStarts = new Map<string, string | null>();
const listeners = new Set<() => void>();
const connectedListeners = new Set<ConnectedListener>();
/** Per workspace, what each connected-listener returned to undo when it disconnects. */
const connectedCleanups = new Map<string, (() => void)[]>();
let selectedKey: string | null = null;
let clock: () => number = () => Date.now();
let version = 0;

const IDLE_INFO: CloudConnectionInfo = { state: "idle", capabilities: null, authority: null, refs: 0, waking: false, woke: false, reattaching: false, connects: 0 };
const IDLE_STATE: WorkspaceConnectionState = { state: "idle" };
const OPENING_STATE: WorkspaceConnectionState = { state: "opening" };

function notify() {
  version++;
  for (const listener of [...listeners]) listener();
}

function entryFor(target: CloudTarget): Entry {
  const key = cloudWorkspaceKey(target.orgId, target.workspaceId);
  let entry = entries.get(key);
  if (!entry) {
    entry = {
      key,
      target,
      refs: 0,
      pending: null,
      connection: null,
      activation: null,
      lastUsed: clock(),
      idle: null,
      wake: null,
      unwatch: null,
      info: IDLE_INFO,
      state: IDLE_STATE,
      parkedAt: null,
      connectedAt: null,
      downAt: null,
      listed: null,
      probing: null,
      retry: null,
      retryAt: 0,
      retryDelay: 0,
      failedBefore: null,
      wokeAt: 0,
      startFailed: null,
    };
    entries.set(key, entry);
  }
  return entry;
}

function setInfo(entry: Entry, patch: Partial<CloudConnectionInfo>) {
  entry.info = { ...entry.info, ...patch };
  notify();
}

function beginWake(entry: Entry) {
  entry.failedBefore = failedStarts.get(entry.key) ?? null;
  entry.wokeAt = clock();
  entry.startFailed = null;
  setInfo(entry, { woke: true });
}

/** The start this window asked for came to nothing: the wake is over, for the header and for everything that waits on it. */
function endWake(entry: Entry, refused: string | null) {
  entry.startFailed = new CloudStartFailed(refused);
  entry.activation = "connect";
  setInfo(entry, { woke: false });
}

function runDisconnected(key: string) {
  const cleanups = connectedCleanups.get(key);
  connectedCleanups.delete(key);
  for (const cleanup of cleanups ?? []) {
    try {
      cleanup();
    } catch {
      /* a listener's cleanup never stops the others */
    }
  }
}

function watch(entry: Entry, connection: CloudWorkspaceConnection) {
  entry.unwatch?.();
  let wasConnected = false;
  entry.unwatch = connection.client.onState((state) => {
    entry.state = state;
    if (state.state === "connected") {
      entry.parkedAt = null;
      entry.connectedAt = clock();
      entry.startFailed = null;
      entry.retryAt = 0;
      entry.retryDelay = 0;
      setInfo(entry, { state: state.state, capabilities: state.capabilities, authority: state.authority, reattaching: false, connects: entry.info.connects + 1 });
      // Every connect, reconnects included: lists are re-read after time away.
      runDisconnected(entry.key);
      const cleanups: (() => void)[] = [];
      for (const listener of [...connectedListeners]) {
        try {
          const cleanup = listener(entry.target, connection.client);
          if (typeof cleanup === "function") cleanups.push(cleanup);
        } catch {
          /* one listener never stops the others */
        }
      }
      connectedCleanups.set(entry.key, cleanups);
      wasConnected = true;
    } else {
      // The server refused the start: asking again cannot help until someone acts, and must not start it later unasked.
      if (state.state === "reconnecting" && entry.info.woke && REFUSED_STARTS.has(state.reason)) {
        void connection.activate("connect").catch(() => undefined);
        endWake(entry, state.reason);
      }
      // Stopped again after running (idle suspend, or stopped elsewhere): the next action wakes it anew.
      setInfo(entry, state.state === "suspended" && wasConnected ? { state: state.state, woke: false } : { state: state.state });
      if (state.state === "suspended" && wasConnected) entry.activation = "connect";
      if (wasConnected && state.state !== "reconnecting") runDisconnected(entry.key);
      // Stopped for an identity change: the api layer closed it; forget it.
      if (state.state === "stopped") drop(entry);
      else if (state.state === "suspended" || state.state === "unavailable") {
        // Parked: its supervisor reads nothing more until a wake (or, unavailable, until its state changes). A list
        // asked for from now on may say it runs again.
        entry.parkedAt = clock();
        settle(entry);
      }
    }
  });
}

function cancelRetry(entry: Entry) {
  if (entry.retry) clearTimeout(entry.retry);
  entry.retry = null;
}

/**
 * Whether this entry's transport is going nowhere on its own: stopped or
 * unavailable (needs attention, deleted) as its supervisor last read it, or
 * never attached.
 */
function parked(entry: Entry): boolean {
  return entry.connection ? entry.state.state === "suspended" || entry.state.state === "unavailable" : !entry.pending;
}

/**
 * Whether the workspace came back under a parked entry, so that its
 * connection must be replaced: a list asked for after it parked says the
 * machine runs, or, for one parked as unavailable, that the workspace is in
 * any state that can be opened again (repaired into stopped, say).
 */
function cameBack(entry: Entry): boolean {
  const listed = entry.listed;
  if (!listed || !parked(entry)) return false;
  // Unavailable (needs attention, deleted) is left for any state that can be opened; stopped only for running.
  const unavailable = !!entry.connection && entry.state.state === "unavailable";
  if (!listed.running && !(unavailable && listed.reachable)) return false;
  return entry.parkedAt === null || listed.at > entry.parkedAt;
}

/**
 * Connected since before the machine was last seen down, and a later list
 * says it runs again. That transport may belong to the runtime that was
 * stopped, or the machine may never have gone down (a stop that failed or
 * was cancelled, a moment of attention-required): only asking it tells.
 */
function suspect(entry: Entry): boolean {
  const listed = entry.listed;
  return (
    !!listed?.running &&
    !!entry.connection &&
    entry.state.state === "connected" &&
    entry.downAt !== null &&
    listed.at > entry.downAt &&
    (entry.connectedAt ?? 0) <= entry.downAt
  );
}

/**
 * Ask a connection that reads connected whether its runtime still answers,
 * with the cheapest read every runtime serves. An answer (a refusal is one)
 * keeps it: a working connection is never torn down. Silence, or a transport
 * that refuses the frame, is a dead one, and it is replaced.
 */
function probe(entry: Entry) {
  const connection = entry.connection;
  if (!connection || entry.probing === connection) return;
  entry.probing = connection;
  const downAt = entry.downAt;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const answered = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), PROBE_WITHIN_MS);
    Promise.resolve()
      .then(() => connection.client.call("session.tabs"))
      .then(
        () => resolve(true),
        // The runtime's own refusal is an answer; anything else never reached it.
        (error: unknown) => resolve(error instanceof WorkspaceRpcError),
      );
  });
  void answered.then((alive) => {
    if (timer) clearTimeout(timer);
    if (entry.probing === connection) entry.probing = null;
    if (entries.get(entry.key) !== entry || entry.connection !== connection) return;
    if (alive) {
      // It answers after the stop: this connection is the running machine's.
      if (entry.downAt === downAt) entry.downAt = null;
      return;
    }
    if (entry.state.state !== "connected") return;
    if (entry.refs === 0) drop(entry);
    else reattach(entry);
  });
}

/** Bring a connection in line with what the list says of its workspace. */
function settle(entry: Entry) {
  if (entries.get(entry.key) !== entry) return;
  if (suspect(entry)) {
    probe(entry);
    return;
  }
  if (!cameBack(entry)) {
    if (!entry.listed?.running) cancelRetry(entry);
    return;
  }
  if (entry.refs === 0) {
    // Nobody holds it: the next lease attaches fresh.
    drop(entry);
    return;
  }
  if (entry.retry) return;
  // Never from inside a client's state callback, and never faster than the backoff.
  entry.retry = setTimeout(() => {
    entry.retry = null;
    if (entries.get(entry.key) === entry && entry.refs > 0 && cameBack(entry)) follow(entry);
  }, Math.max(0, entry.retryAt - clock()));
}

/**
 * Follow a workspace that came back. A parked connection's supervisor waits
 * for its activation to change: telling it `connect` again makes it open
 * afresh on the same connection, which comes up without a teardown, so
 * nothing showing it blanks (#1288). Only an entry without a connection (its
 * attach failed) attaches anew.
 */
function follow(entry: Entry) {
  const connection = entry.connection;
  if (!connection) {
    reattach(entry);
    return;
  }
  const backoff = { delay: entry.retryDelay, at: entry.retryAt };
  entry.retryDelay = Math.min(REATTACH_MAX_MS, Math.max(REATTACH_FIRST_MS, entry.retryDelay * 2));
  entry.retryAt = clock() + entry.retryDelay;
  // Opened again from now: a list asked for before this says nothing about it.
  entry.parkedAt = clock();
  entry.activation = "connect";
  void Promise.resolve()
    .then(() => connection.activate("connect"))
    .catch(() => {
      // The transport refused: attach anew, as before, on the backoff this try did not use.
      if (entries.get(entry.key) !== entry || entry.connection !== connection || entry.refs === 0) return;
      entry.retryDelay = backoff.delay;
      entry.retryAt = backoff.at;
      reattach(entry);
    });
}

/**
 * Tear the connection down and attach fresh, for the surfaces still holding
 * it. Always `connect`: a workspace that is stopped after all stays stopped.
 */
function reattach(entry: Entry) {
  cancelRetry(entry);
  entry.unwatch?.();
  entry.unwatch = null;
  runDisconnected(entry.key);
  const connection = entry.connection;
  const pending = entry.pending;
  entry.connection = null;
  entry.pending = null;
  entry.activation = null;
  entry.state = IDLE_STATE;
  entry.parkedAt = null;
  entry.downAt = null;
  entry.probing = null;
  entry.retryDelay = Math.min(REATTACH_MAX_MS, Math.max(REATTACH_FIRST_MS, entry.retryDelay * 2));
  entry.retryAt = clock() + entry.retryDelay;
  detachCloudTerminals(entry.key);
  if (connection) connection.close();
  else if (pending) void pending.then((late) => late.close()).catch(() => undefined);
  setInfo(entry, { woke: false, reattaching: true });
  // Its failure leaves the entry without a connection: tried again after the backoff while the list says it runs.
  void open(entry, "connect").then(
    () => undefined,
    () => settle(entry),
  );
}

/**
 * What the workspace list says about a workspace. A list is only ever read,
 * so nothing here wakes compute: a connection that must follow its workspace
 * back attaches with `connect`.
 */
export function noteCloudWorkspaceListed(target: CloudTarget, listed: CloudWorkspaceListed) {
  const key = cloudWorkspaceKey(target.orgId, target.workspaceId);
  const entry = entries.get(key);
  const before = entry?.listed;
  // An older list than the one already taken says nothing new.
  if (before && listed.at < before.at) return;
  failedStarts.set(key, listed.failedStart ?? null);
  if (!entry) return;
  entry.listed = listed;
  if (listed.running || listed.starting) {
    entry.startFailed = null;
    entry.failedBefore = null;
  } else if (entry.info.woke && listed.failedStart) {
    // A list asked for before the wake, or that says what was known then, is about an earlier start.
    if (listed.at < entry.wokeAt) entry.failedBefore = listed.failedStart;
    else if (listed.failedStart !== entry.failedBefore) endWake(entry, null);
  }
  if (!listed.running) {
    // Only a machine stopped or on its way down makes a connection suspect; one coming up is still booting (#1288).
    if (!listed.starting) entry.downAt = Math.max(entry.downAt ?? 0, listed.at);
    // It was running and is stopped (or stopping) now: the wake that started it is spent, the next action asks anew.
    const spent = !!before?.running;
    if (spent && entry.activation === "wake") entry.activation = "connect";
    if (entry.info.reattaching || (spent && entry.info.woke)) setInfo(entry, { reattaching: false, ...(spent ? { woke: false } : {}) });
  }
  settle(entry);
}

/** A completed explicit restart invalidates the old relay. Held leases follow a fresh connect; never wake. */
export function reconnectCloudWorkspace(target: CloudTarget) {
  const entry = entries.get(cloudWorkspaceKey(target.orgId, target.workspaceId));
  if (!entry) return;
  if (entry.refs > 0) reattach(entry);
  else drop(entry);
}

/** Close a connection now, whoever holds it. */
function drop(entry: Entry) {
  if (entry.idle) clearTimeout(entry.idle);
  entry.idle = null;
  cancelRetry(entry);
  entry.unwatch?.();
  entry.unwatch = null;
  runDisconnected(entry.key);
  const connection = entry.connection;
  const pending = entry.pending;
  entry.connection = null;
  entry.pending = null;
  entry.activation = null;
  entry.state = IDLE_STATE;
  entry.refs = 0;
  entries.delete(entry.key);
  detachCloudTerminals(entry.key);
  if (connection) connection.close();
  else if (pending) void pending.then((late) => late.close()).catch(() => undefined);
  notify();
}

function live(): Entry[] {
  return [...entries.values()].filter((entry) => entry.connection || entry.pending);
}

/** Beyond `MAX_CONNECTIONS`, close the least recently used unheld one; never evict held connections (`refs > 0`), the selected one, or `keep`. */
function evict(keep: Entry) {
  const open = live();
  if (open.length <= MAX_CONNECTIONS) return;
  const candidates = open
    .filter((entry) => entry !== keep && entry.key !== selectedKey && entry.refs === 0)
    .sort((a, b) => a.lastUsed - b.lastUsed);
  for (const entry of candidates.slice(0, open.length - MAX_CONNECTIONS)) drop(entry);
}

function stronger(a: LeaseActivation | null, b: LeaseActivation): boolean {
  return b === "wake" && a !== "wake";
}

async function open(entry: Entry, activation: LeaseActivation): Promise<CloudWorkspaceConnection> {
  // Someone else closed the api's connection underneath (the full-window page): start over.
  if (entry.connection && !hasWorkspaceConnection({ kind: "cloud", organizationId: entry.target.orgId, workspaceId: entry.target.workspaceId })) {
    entry.unwatch?.();
    entry.unwatch = null;
    runDisconnected(entry.key);
    entry.connection = null;
    entry.pending = null;
    entry.activation = null;
    entry.state = IDLE_STATE;
    entry.parkedAt = null;
  }
  if (!entry.pending) {
    const target = { kind: "cloud" as const, organizationId: entry.target.orgId, workspaceId: entry.target.workspaceId };
    entry.activation = activation;
    if (activation === "wake") beginWake(entry);
    const pending = workspaceConnection(target, activation).then((connection) => {
      if (!connection) throw new Error("cloud_workspace_not_connected");
      return connection;
    });
    entry.pending = pending;
    setInfo(entry, { state: "opening" });
    try {
      const connection = await pending;
      if (entry.pending !== pending) {
        // Dropped while it opened.
        connection.close();
        throw new Error("cloud_connection_closed");
      }
      entry.connection = connection;
      watch(entry, connection);
      evict(entry);
      return connection;
    } catch (error) {
      if (entry.pending === pending) {
        entry.pending = null;
        entry.activation = null;
        setInfo(entry, { state: "idle" });
      }
      throw error;
    }
  }
  const connection = await entry.pending;
  if (stronger(entry.activation, activation)) {
    entry.activation = activation;
    beginWake(entry);
    await connection.activate(activation);
  }
  return connection;
}

/**
 * Hold a connection to a workspace. `connect` never resumes a stopped
 * workspace; `wake` does, once (see `wakeCloudConnection` to share one wake
 * among concurrent callers). Release the lease when done.
 */
export async function retainCloudConnection(target: CloudTarget, activation: LeaseActivation = "connect"): Promise<CloudLease> {
  const entry = entryFor(target);
  entry.refs++;
  entry.lastUsed = clock();
  if (entry.idle) clearTimeout(entry.idle);
  entry.idle = null;
  setInfo(entry, { refs: entry.refs });
  let connection: CloudWorkspaceConnection;
  try {
    connection = await open(entry, activation);
  } catch (error) {
    releaseEntry(entry);
    throw error;
  }
  let released = false;
  return {
    key: entry.key,
    connection,
    client: connection.client,
    current: () => (entries.get(entry.key) === entry ? entry.connection : null),
    state: () => (entries.get(entry.key) !== entry ? IDLE_STATE : entry.connection ? entry.state : entry.pending ? OPENING_STATE : IDLE_STATE),
    ended: () => entries.get(entry.key) !== entry,
    release: () => {
      if (released) return;
      released = true;
      releaseEntry(entry);
    },
  };
}

function releaseEntry(entry: Entry) {
  if (entries.get(entry.key) !== entry) return;
  entry.refs = Math.max(0, entry.refs - 1);
  entry.lastUsed = clock();
  setInfo(entry, { refs: entry.refs });
  if (entry.refs > 0) return;
  if (!entry.connection && !entry.pending) {
    cancelRetry(entry);
    entries.delete(entry.key);
    notify();
    return;
  }
  if (entry.idle) clearTimeout(entry.idle);
  entry.idle = setTimeout(() => {
    entry.idle = null;
    if (entry.refs === 0 && entries.get(entry.key) === entry) drop(entry);
  }, IDLE_CLOSE_MS);
}

/**
 * Wake a workspace and hold its connection: the one path by which sending,
 * starting a session or opening a terminal resumes stopped compute. However
 * many surfaces ask at once, one `wake` goes out; each caller gets its own
 * lease.
 */
export async function wakeCloudConnection(target: CloudTarget): Promise<CloudLease> {
  const entry = entryFor(target);
  if (entry.activation !== "wake") {
    if (!entry.wake) {
      setInfo(entry, { waking: true });
      entry.wake = (async () => {
        const lease = await retainCloudConnection(target, "wake");
        // The flight's own hold ends once the callers took theirs.
        queueMicrotask(lease.release);
      })().finally(() => {
        entry.wake = null;
        if (entries.get(entry.key) === entry) setInfo(entry, { waking: false });
      });
    }
    await entry.wake;
  }
  return retainCloudConnection(target, "connect");
}

/** The start a wait was for failed. `refused` is the server's code when it would not start it; else the workspace list has why. */
export class CloudStartFailed extends Error {
  constructor(readonly refused: string | null = null) {
    super("The cloud workspace did not start. Try again.");
  }
}

/**
 * Answers to a start that stay the same until someone acts on them; anything
 * else is tried again. A code of 32 characters or more is not among them: it
 * reaches this window redacted.
 */
const REFUSED_STARTS = new Set(["COMPUTE_QUOTA_EXCEEDED", "compute_suspended", "cloud_workspace_policy_denied"]);

/** The longest a wait goes on for a machine that is still starting. */
const STARTING_WITHIN_MS = 15 * 60 * 1000;
/** How long a machine that finished starting has to connect. */
const STARTED_WITHIN_MS = 60 * 1000;
/** How often such a wait reads what the list says: a list does not announce itself to a wait. */
const LOOK_EVERY_MS = 5 * 1000;

/**
 * Resolve with the lease's client once it is connected; reject when the
 * runtime cannot be reached in time, needs an update, the connection was
 * closed for good, or (with `stoppedIsError`) the workspace is stopped. A
 * wake passes through a stopped state, so it is not an error by default.
 *
 * It follows the lease, not one client: when the manager replaces the
 * connection (the workspace stopped and came back), the wait continues on
 * the new one and resolves with its client. It never waits out the timeout
 * on a client that was closed.
 *
 * `whileStarting` is for a wait that follows a wake: a slow machine can take
 * longer than `withinMs`, so the wait goes on while the workspace list says it
 * is starting, and for a minute after, up to `STARTING_WITHIN_MS` in all. It
 * ends with `CloudStartFailed` as soon as the list says that start failed.
 * `signal` ends the wait when the person stops waiting; the machine goes on.
 */
export function waitCloudConnected(
  lease: CloudLease,
  withinMs = 5 * 60 * 1000,
  options: { stoppedIsError?: boolean; whileStarting?: boolean; signal?: AbortSignal } = {},
): Promise<WorkspaceRpcClient> {
  return new Promise((resolve, reject) => {
    let stop: (() => void) | null = null;
    let settled = false;
    const finish = (error: Error | null, client?: WorkspaceRpcClient) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stop?.();
      options.signal?.removeEventListener("abort", stopWaiting);
      if (error) reject(error);
      else resolve(client!);
    };
    const stopWaiting = () => finish(new Error("cloud_wait_stopped"));
    const startedAt = Date.now();
    let startingAt: number | null = null;
    const isStarting = () => !!options.whileStarting && !!entries.get(lease.key)?.listed?.starting;
    const last = startedAt + Math.max(withinMs, STARTING_WITHIN_MS);
    /** Reject once the time is up; else look again then, or sooner where the list can still move it. */
    const look = () => {
      const now = Date.now();
      const starting = isStarting();
      if (starting) startingAt = now;
      const until = Math.min(last, Math.max(startedAt + withinMs, startingAt === null ? 0 : startingAt + STARTED_WITHIN_MS));
      if (now >= until) finish(new Error(starting ? "cloud_workspace_still_starting" : "cloud_workspace_unreachable"));
      else timer = setTimeout(look, Math.min(until - now, options.whileStarting ? LOOK_EVERY_MS : Infinity));
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
      if (lease.ended()) return finish(new Error("cloud_connection_closed"));
      const connection = lease.current();
      const state = lease.state();
      const startFailed = options.whileStarting ? entries.get(lease.key)?.startFailed : null;
      if (state.state === "connected" && connection) finish(null, connection.client);
      else if (startFailed) finish(startFailed);
      else if (state.state === "updateRequired") finish(new Error("cloud_runtime_update_required"));
      else if (state.state === "unavailable") finish(new Error(WORKSPACE_NOT_REACHABLE));
      else if (state.state === "stopped") finish(new Error("cloud_connection_closed"));
      else if (state.state === "suspended" && options.stoppedIsError) finish(new Error("cloud_workspace_stopped"));
    };
    // Every state change of every connection, a replacement and a close included, is published by the manager.
    stop = subscribeCloudConnections(check);
    options.signal?.addEventListener("abort", stopWaiting);
    if (options.signal?.aborted) stopWaiting();
    else check();
    if (settled) stop();
    else look();
  });
}

/**
 * Run `listener` on every connect of every workspace (reconnects included),
 * with the target and its client. What it returns runs when that connection
 * goes away. Returns an unsubscribe.
 */
export function onCloudConnected(listener: ConnectedListener): () => void {
  connectedListeners.add(listener);
  return () => connectedListeners.delete(listener);
}

/** The session the main slot shows is in this workspace: its connection is never evicted. */
export function setSelectedCloudConnection(key: string | null) {
  selectedKey = key;
}

export function cloudConnectionInfo(key: string): CloudConnectionInfo {
  return entries.get(key)?.info ?? IDLE_INFO;
}

/** The connected client of a workspace, if one is held and connected now. */
export function connectedCloudClient(key: string): WorkspaceRpcClient | null {
  const entry = entries.get(key);
  return entry?.connection && entry.info.state === "connected" ? entry.connection.client : null;
}

export function subscribeCloudConnections(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** A workspace's connection state for a row or a header. */
export function useCloudConnection(key: string): CloudConnectionInfo {
  return useSyncExternalStore(subscribeCloudConnections, () => cloudConnectionInfo(key), () => IDLE_INFO);
}

/** Changes whenever any connection does. */
export function useCloudConnectionsVersion(): number {
  return useSyncExternalStore(subscribeCloudConnections, () => version, () => 0);
}

/** Close one workspace's connection now (deleted, archived, or no longer a member). */
export function closeCloudConnection(target: CloudTarget) {
  const entry = entries.get(cloudWorkspaceKey(target.orgId, target.workspaceId));
  if (entry) drop(entry);
}

/** Close one organization's connections and forget them: the user left it (CS-18). */
export function closeCloudConnectionsIn(orgId: string) {
  const gone = [...entries.values()].filter((entry) => entry.target.orgId === orgId);
  if (!gone.length) return;
  for (const entry of gone) drop(entry);
  if (selectedKey && !entries.has(selectedKey)) selectedKey = null;
  notify();
}

/** Close every connection (sign-out, another user) and forget them. */
export function resetCloudConnections() {
  for (const entry of [...entries.values()]) drop(entry);
  entries.clear();
  failedStarts.clear();
  selectedKey = null;
  notify();
}

/** Open connections, for tests and diagnostics. */
export function liveCloudConnections(): string[] {
  return live().map((entry) => entry.key);
}

/** For tests: a controllable clock for least-recently-used order. */
export function setCloudConnectionClock(now: (() => number) | null) {
  clock = now ?? (() => Date.now());
}
