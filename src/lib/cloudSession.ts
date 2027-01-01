import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { WorkspaceStatus } from "@/lib/cloudPendingMessages";
import { useRuntimeModels } from "@/lib/cloudModels";
import { goesOnSoon } from "@terminalx/portable/goesOn";
import type { RuntimeSession, RuntimeSessionTab, WorkspaceConnectionState, WorkspaceYou } from "@terminalx/portable/workspace";
import { collabGranted } from "@terminalx/portable/workspaceCollab";
import { RemoteGit, listRepositories, type RemoteRepository } from "@terminalx/portable/workspaceGit";
import { createTerminal } from "@/components/terminal/TerminalView";
import { useAccount } from "@/lib/account";
import { onAppResume } from "@/lib/appResume";
import { experimental, type CloudWorkspaceConnection, type CloudWorkspaceListItem } from "@/lib/api";
import {
  CloudStartFailed,
  closeCloudConnection,
  noteCloudWorkspaceListed,
  retainCloudConnection,
  setSelectedCloudConnection,
  subscribeCloudConnections,
  useCloudConnection,
  waitCloudConnected,
  wakeCloudConnection,
  type CloudLease,
} from "@/lib/cloudConnections";
import {
  closeCloudAgentTab,
  flushCloudAgentCache,
  loadCloudAgents,
  markCloudAgentsOffline,
  reconcileCloudAgents,
  refreshFromCheckpoint,
  startOutboxPolling,
  syncLiveTabs,
  useCloudAgents,
  watchLiveTabs,
  type CloudAgentTab,
} from "@/lib/cloudAgents";
import { lastKnownWorkspace, refreshCloudCatalog, repositoryOf, useCloudCatalog } from "@/lib/cloudCatalog";
import { phaseOf, settled } from "@/lib/cloudCreate";
import { deletion, failedStart, isOpen, lifecycleErrorMessage, machineReachable, machineRunning, machineStarting, resumeFailed, stopping, useCloudWorkspaceDeleted } from "@/lib/cloudLifecycle";
import { ensureCloudSyncReady } from "@/lib/cloudMirror";
import {
  accessLoss,
  accessLostReason,
  canTypeInTerminals,
  clearCollabAccess,
  ACCESS_GRACE_MS,
  forgetCollabAccess,
  knownYou,
  listedYou,
  mayUsePreviews,
  notShared,
  sharingKnown,
  startCollab,
  useCollab,
  type SessionLock,
} from "@/lib/cloudCollab";
import { resolveCloudAttention } from "@/lib/cloudAttention";
import { cloudAgentLabel, cloudTabTitle } from "@/lib/cloudRowState";
import { closeCloudTerminal, createCloudTerminal, detachCloudTerminals, followCloudTerminals, quietCloudTerminals, sessionTerminals, syncCloudTerminals, useCloudTerminals, type CloudTerminal } from "@/lib/cloudTerminals";
import { cloudGitSource, desktopGitIdentity, type GitSource } from "@/lib/gitSource";
import { cloudWorkspaceHost } from "@/lib/cloudWorkspaceHost";
import type { RemovableWorkspace } from "@/lib/workspaceRemoval";
import { agentPtyServed, clearCloudWake, cloudAsleep, cloudComingUp, cloudSessionBackend, type SessionBackend } from "@/lib/sessionBackend";
import { closeTerminal, getTerminalState, openTerminal as openLocalPty, selectSessionTab, type SelectedSessionTab } from "@/lib/terminal";
import { cloudProviderLabel, useCloudProviderDescriptors } from "@/lib/cloudProviders";
import { useTheme } from "@/lib/theme";
import { cloudFileSource, registerFileSource, type CloudFileSource } from "@/lib/workspaceFiles";
import { cloudWorkspaceKey, cloudWorkspaceRoot, parseCloudWorkspaceKey, type RemotePath } from "@/types/target";
import type { SessionEntry, TabEntry } from "@/types/session";
import type { MachineConnectionState, PairedMachine } from "@/types/machines";

/** A cloud provider's display name, from its descriptor (PRO-415). */
export function cloudProviderName(provider: string | null | undefined): string {
  if (!provider) return "Development runtime";
  return cloudProviderLabel(provider);
}

export type ConnectionChip = { label: string; tone: "live" | "pending" | "offline" };

/** The workspace cannot be reached as it stands: it needs attention, or it was deleted (#1582). Settled: nothing spins. */
export const UNAVAILABLE_LABEL = "Unavailable";

/**
 * Whether this session's workspace cannot be connected to as it stands: the
 * list says it needs attention or was deleted. A transport parked because the
 * API said so decides only where there is no list: a list in any other state
 * (repaired into stopped, coming up, running) is newer news, and the
 * connection opens again for it (#1582). A live connection says otherwise,
 * whatever an older list reads.
 */
export function workspaceUnreachable(state: WorkspaceConnectionState, workspaceState: string | null): boolean {
  if (state.state === "connected") return false;
  if (workspaceState === "attention-required" || workspaceState === "destroyed") return true;
  return state.state === "unavailable" && workspaceState === null;
}

/**
 * Why the workspace cannot be reached, in a sentence: the list's own word
 * for what needs attention when it has one (the sidebar's "Needs attention"),
 * else what the state means.
 */
export function unreachableReason(item: CloudWorkspaceListItem | null, state: WorkspaceConnectionState): string {
  const workspaceState = item?.workspace.state ?? null;
  if (workspaceState === "destroyed" || (state.state === "unavailable" && state.reason === "destroyed" && !workspaceState)) return "The VM was deleted.";
  const attention = item ? resolveCloudAttention(item) : null;
  if (attention) return attention.message;
  return "The VM needs attention and can't be reached until it is repaired. Open it to see why.";
}

/** The workspace list says the machine is coming up: provisioning, its first launch still running, or a resume in flight. */
export function workspaceStarting(item: CloudWorkspaceListItem | null | undefined): boolean {
  if (!item) return false;
  if (item.workspace.state === "provisioning") return true;
  if (item.workspace.launch && !settled(phaseOf(item))) return true;
  return isOpen(item.latestOperation) && item.latestOperation?.action === "resume";
}

/** This window attaching to a workspace that is already running. */
export const CONNECTING_LABEL = "Connecting…";
/** The connection dropped, or its workspace came back and this window attaches to it again. */
export const RECONNECTING_LABEL = "Reconnecting…";
/** A stop is running: the machine is on its way down, whoever asked. */
export const STOPPING_LABEL = "Stopping…";
/** The workspace's machine coming up: being provisioned, or resumed from a stop. */
export const STARTING_LABEL = "Starting…";
/** This desktop woke a stopped workspace, and its machine is coming back. */
export const RESUMING_LABEL = "Waking…";
/**
 * Every label the chip shows while something is still happening. Each ends in
 * an ellipsis; a state that has settled ("Live", "Stopped") never does.
 */
export const IN_PROGRESS_LABELS = [CONNECTING_LABEL, RECONNECTING_LABEL, STOPPING_LABEL, STARTING_LABEL, RESUMING_LABEL] as const;

/** While waking, the chip only moves forward: Resuming…, then Connecting…, then Live. */
export const WAKE_STEPS = [RESUMING_LABEL, CONNECTING_LABEL] as const;
/** While the machine comes up (provisioned, or resumed elsewhere), likewise: Starting…, then Connecting…, then Live (#1288). */
export const START_STEPS = [STARTING_LABEL, CONNECTING_LABEL] as const;

/**
 * The connection chip: a short label, and whether it is live, on its way, or
 * not there. A stopped workspace is never shown as live, even while an old
 * connection still reads connected, unless this desktop woke it. `woke` is
 * set once an interactive action asked for compute (CS-7's single wake).
 *
 * "Starting…" is the machine's: a workspace that is being provisioned or
 * resumed (`starting`, from the workspace list). A workspace that is running
 * and that this window is only attaching to (a member opening a session
 * someone else has live) reads "Connecting…", also while the relay waits for
 * its runtime: nothing is starting there. A connection parked since the stop
 * (`suspended`) learns of the start only once the machine is up, so the list's
 * word counts there too.
 *
 * "Live" is the transport's word alone: `state` is the connection's own
 * state, never the workspace list's. While a stop runs (`stopping`, from the
 * list's operation) it reads "Stopping…", then "Stopped": never "Starting…"
 * or "Live" for a machine on its way down. A window attaching again after
 * its workspace came back (`reattaching`) reads "Reconnecting…" until the
 * transport is really up.
 *
 * Both coming-up sequences only move forward: `wakeFloor` is the step this
 * view already showed (1 once it read "Connecting…"), so a dial the relay
 * turns away while the runtime boots never takes the chip back to
 * "Resuming…" or "Starting…". "Reconnecting…" is only for a connection that
 * was up and was lost (the transport's own `reconnecting`), or one attached
 * again after its workspace came back.
 */
export function cloudConnectionChip(
  state: WorkspaceConnectionState,
  workspaceState: string | null,
  options: { woke?: boolean; wakeFloor?: number; starting?: boolean; stopping?: boolean; deleting?: boolean; reattaching?: boolean } = {},
): ConnectionChip {
  if (options.deleting) return { label: "Deleting…", tone: "pending" };
  if (workspaceState === "archived" && !options.woke) return { label: "Archived", tone: "offline" };
  if (state.state === "updateRequired") return { label: "Update required", tone: "offline" };
  if (options.stopping) return { label: STOPPING_LABEL, tone: "pending" };
  // Needs attention or deleted: nothing connects, however it was asked (a wake included), until its state changes.
  if (workspaceUnreachable(state, workspaceState)) return { label: UNAVAILABLE_LABEL, tone: "offline" };
  // Parked unavailable, but the list says the workspace can be reached now: it is opening again for that list.
  if (state.state === "unavailable") state = { state: "opening" };
  if (options.woke && state.state !== "connected" && state.state !== "stopped") {
    // Waking: never back from Connecting to Starting while the runtime retries.
    const step = Math.max(options.wakeFloor ?? 0, state.state === "connecting" || state.state === "reconnecting" ? 1 : 0);
    return { label: WAKE_STEPS[step], tone: "pending" };
  }
  if (options.starting && !options.reattaching && (state.state === "opening" || state.state === "waitingForRuntime" || state.state === "connecting" || state.state === "suspended")) {
    const step = Math.max(options.wakeFloor ?? 0, state.state === "connecting" ? 1 : 0);
    return { label: START_STEPS[step], tone: "pending" };
  }
  // Stopped by the list, and nothing resumes it: Stopped, whatever the transport is still doing
  // (reading connected from before the stop, or trying again until it finds out). Nothing is starting.
  if (workspaceState === "suspended" && !options.woke && !options.starting && state.state !== "stopped") return { label: "Stopped", tone: "offline" };
  switch (state.state) {
    case "connected":
      // What this person may do here is the role chip's to say, not the connection's.
      return { label: "Live", tone: "live" };
    case "connecting":
    case "opening":
      return { label: options.reattaching ? RECONNECTING_LABEL : CONNECTING_LABEL, tone: "pending" };
    case "reconnecting":
      return { label: RECONNECTING_LABEL, tone: "pending" };
    case "waitingForRuntime":
      if (workspaceState === "provisioning" || options.starting) return { label: STARTING_LABEL, tone: "pending" };
      return { label: options.reattaching ? RECONNECTING_LABEL : CONNECTING_LABEL, tone: "pending" };
    case "suspended":
      if (options.reattaching) return { label: RECONNECTING_LABEL, tone: "pending" };
      return { label: workspaceState === "archived" ? "Archived" : "Stopped", tone: "offline" };
    case "stopped":
      return { label: "Disconnected", tone: "offline" };
    default:
      if (options.reattaching) return { label: RECONNECTING_LABEL, tone: "pending" };
      if (workspaceState === "suspended") return { label: "Stopped", tone: "offline" };
      if (workspaceState === "archived") return { label: "Archived", tone: "offline" };
      return { label: "Not connected", tone: "offline" };
  }
}

/** The chip's label as the status line under a queued message reads it (#1291). */
export function cloudWorkspaceStatus(chip: ConnectionChip): WorkspaceStatus {
  switch (chip.label) {
    case STARTING_LABEL:
      return "starting";
    case RESUMING_LABEL:
      return "resuming";
    case CONNECTING_LABEL:
    case RECONNECTING_LABEL:
      return "connecting";
    case "Live":
      return "live";
    case "Stopped":
      return "stopped";
    case UNAVAILABLE_LABEL:
      return "unavailable";
    default:
      return null;
  }
}

/** Everything SessionView needs to show a cloud session beyond its backend. */
export interface CloudSessionModel {
  backend: SessionBackend;
  /**
   * What Files and Changes show: the session's own `worktree`, the `workspace`'s folder it works in, that folder
   * although it works in a worktree an older runtime does not name (`unnamed`), or nothing, its worktree `gone`.
   */
  checkout?: SessionPlace["kind"];
  /** The session as SessionView reads a local one; its `cwd` is the workspace's display root, never a local path. */
  session: SessionEntry;
  orgId: string;
  workspaceId: string;
  workspaceKey: string;
  root: RemotePath;
  /** The repository (`owner/name`) or the workspace's name. */
  projectName: string;
  workspaceName: string;
  location: { provider: string; org: string };
  connection: { label: string; tone: "live" | "pending" | "offline" };
  connected: boolean;
  /**
   * Why the workspace cannot be reached (#1582): it needs attention (its
   * machine is gone, a resume failed) or it was deleted. Null while it can.
   * The connection is not retried meanwhile; it follows once the list says
   * the workspace's state changed.
   */
  unavailable: string | null;
  /** This attachment may type into terminals and write files and Git. */
  manage: boolean;
  /**
   * PRO-30: this person's access to a shared workspace (live, last known, or
   * from the workspace list), and whether the live connection speaks
   * `collab/1` (presence, notes, tab leases). `you` is null when sharing does
   * not apply (an older server or runtime).
   */
  collab: { key: string; you: WorkspaceYou | null; live: boolean; notShared: boolean };
  /**
   * This person may not open the workspace: it was never shared with them
   * (`not-shared`), or their access ended (`removed`: a revoked share, a
   * workspace made private, or membership gone). The session then shows the
   * lock pane and nothing of the workspace: no tabs, terminals, lease,
   * presence or notes, and no connection is held or retried. `deleted`: the
   * workspace itself was deleted (#502), and the pane says so instead.
   */
  locked: SessionLock | null;
  /** Read the workspace list again, and connect again if it says this person has access now. */
  recheckAccess(): void;
  /** May take control of a terminal: manage, or a driver of a shared workspace. */
  mayControlTerminals: boolean;
  /**
   * Opening a terminal may wake this stopped workspace: only for someone who
   * would manage it once it runs (terminals are a manager's). A viewer or a
   * driver is never offered a wake that would end in a refusal.
   */
  canWakeForTerminal: boolean;
  /** Stopped as far as this client knows: nothing here attaches or wakes until an interactive command. */
  asleep: boolean;
  /** `asleep`, and on its way back, as the header chip says: nothing offers to start it again. */
  comingUp: boolean;
  terminals: CloudTerminal[];
  /**
   * A new terminal on the VM. On a stopped workspace it opens only with
   * `wake: true`, the reader's explicit choice: one wake, then the terminal
   * once the runtime is back. Without it a stopped workspace stays stopped.
   */
  openTerminal(options?: { wake?: boolean }): Promise<void>;
  /**
   * A local PTY opened in this workspace's synced folder once its initial copy
   * has landed on this computer (PRO-143).
   */
  openLocalTerminal?: () => Promise<void>;
  /** Adds an agent tab and selects it; resolves to its id where the runtime names it. */
  addAgentTab(params: { agent: string; model?: string; effort?: string | null; mode?: string }): Promise<string | void>;
  /**
   * Close a tab on the runtime (#1325): an agent tab's process is stopped and
   * the tab dropped from the session; a terminal's shell is ended. It is the
   * runtime's, so it closes for everyone in the workspace.
   */
  closeTab(tab: SelectedSessionTab): Promise<void>;
  /**
   * Why this person may not close the session's tabs, or null when they may.
   * Closing an agent tab or ending a shell is a manager's (docs/CLOUD-SHARING.md):
   * a driver may type and approve, and the runtime refuses them a close.
   */
  closeBlockedReason: string | null;
  /**
   * The runtime has listed this session's agent tabs and its shells since it
   * connected, so a tab that is in neither list is closed: what this viewer's
   * layout says of it can go (#1325). False while either list may be partial.
   */
  tabsListed: boolean;
  /** The runtime supports adding tabs to an existing session (`session/2`). */
  canAddTabs: boolean;
  /** Agents the runtime has (`agents/1`), else the two every runtime ships. */
  agents: { id: string; name: string }[];
  client: CloudWorkspaceConnection["client"] | null;
  terminalBase: () => ReturnType<typeof createTerminal>;
  repositories: RemoteRepository[] | null;
  /** Error message when repository discovery failed; null while loading or after success. */
  repositoriesError: string | null;
  /** Retry repository discovery immediately, cancelling any pending backoff timer. */
  retryRepositories(): void;
  repository: string | null;
  selectRepository(repo: string | null): void;
  gitSource: GitSource | undefined;
  fileSource: CloudFileSource | undefined;
  /**
   * The worktree this session runs in, removed on the runtime that holds it
   * (`workspace/1`). Only for a manager of a connected workspace, and absent
   * for a session in the repository's main directory.
   */
  removableWorkspace: RemovableWorkspace | undefined;
  /** The folder this session works in on the runtime (its worktree or checkout), as the runtime reports it; null until it has. */
  checkoutPath?: string | null;
  /**
   * A session on a paired machine (PRO-347) rather than in a cloud workspace:
   * where it runs and how that machine is reached. Everything that belongs to
   * an organization (sharing, presence, leases, wake and sleep, price, the
   * mirror) is absent for it; `orgId` is empty and `collab` never live.
   */
  machine?: MachineSessionPlace;
  /**
   * PRO-28: the Ports panel's inputs. `offered` is false for anyone who may
   * not use previews (not a manager, nor a driver who may approve) and for a
   * locked session: the panel and every entry to it are then left out.
   */
  ports: { offered: boolean; state: WorkspaceConnectionState; connectionId: string | null };
  error: string | null;
}

/** Where a machine session runs (docs/MACHINES.md decision 1). */
export interface MachineSessionPlace {
  machineId: string;
  projectId: string;
  /** The paired machine's record; null once it is no longer paired. */
  record: PairedMachine | null;
  name: string;
  /** Git for the session's checkout, independent of the side panel's repository picker. */
  checkoutGitSource: GitSource | undefined;
  checkoutRepository: string | null;
  /** How the machine is reached now (21.09): direct, relay, reconnecting, offline… */
  state: MachineConnectionState;
  /** The session checkout's Git, independent of the repository selected in Changes. */
  branchGit?: { source: GitSource; remote: string | null; baseRef: string | null };
}

const NOT_CONNECTED: WorkspaceConnectionState = { state: "idle" };
const DEFAULT_AGENTS = [
  { id: "claude", name: cloudAgentLabel("claude") },
  { id: "codex", name: cloudAgentLabel("codex") },
  { id: "antigravity", name: cloudAgentLabel("antigravity") },
];
/** How long until the list is read again while a lock pane shows: 5 s, then up to 30 s. */
export const ACCESS_POLL_MS = [5_000, 10_000, 20_000, 30_000] as const;
const REPO_RETRY_INITIAL_MS = 250;
const REPO_RETRY_MAX_MS = 10_000;
const NO_TABS: TabEntry[] = [];
/** Why a driver or a viewer has no close on a cloud session's tabs. */
export const CLOSE_NEEDS_MANAGER = "Closing tabs and terminals needs a VM admin.";
const NO_TERMINALS: CloudTerminal[] = [];

function statusShown(tab: CloudAgentTab, asleep: boolean): TabEntry["status"] {
  const { status, process, pendingPermissions } = tab.info;
  // The runtime holds a request open for as long as someone can answer it, so the tab waits whatever it says of the
  // process: an older one reports a chat agent, which has no terminal, as exited while it asks.
  if (!asleep && pendingPermissions.length > 0) return "waiting";
  // A stopped workspace is never shown as Working (PRO-23 rule 5), nor a tab whose process ended.
  if ((asleep || process === "exited") && (status === "in_progress" || status === "waiting")) return "idle";
  return status;
}

/** Where a cloud session works, as its runtime says it. */
export type SessionPlace = { kind: "workspace" | "unnamed" | "gone" } | { kind: "worktree"; repo: string };

export function sessionPlace(session: Pick<RuntimeSession, "worktreeName" | "fileRepository"> | null): SessionPlace {
  if (!session?.worktreeName) return { kind: "workspace" };
  if (session.fileRepository === undefined) return { kind: "unnamed" };
  return session.fileRepository ? { kind: "worktree", repo: session.fileRepository } : { kind: "gone" };
}

/** The repository Changes shows: the one the reader picked, else the session's own worktree, else the primary one. */
export function shownRepository(repositories: readonly RemoteRepository[] | null, place: SessionPlace, picked: string | null): string | null {
  if (!repositories || place.kind === "gone") return null;
  const has = (repo: string) => repositories.some((candidate) => candidate.repo === repo);
  if (picked && has(picked)) return picked;
  if (place.kind === "worktree") return has(place.repo) ? place.repo : null;
  return repositories[0]?.repo ?? null;
}

/** The tab's process as its terminal view reads it: a chat agent runs without a terminal to attach to. */
export function terminalProcess(info: CloudAgentTab["info"]): CloudAgentTab["info"]["process"] {
  return info.transport === "structuredStdio" && info.process === "running" ? "exited" : info.process;
}

/** A runtime's agent tab as SessionView reads a tab (a cloud workspace's, or a machine's). `listed`: the same tab in the runtime's session list. */
export function tabEntry(tab: CloudAgentTab, asleep: boolean, listed?: RuntimeSessionTab): TabEntry {
  const { info } = tab;
  // The list may be older than the tab: at work or asking, the chat has gone on already.
  const quiet = !asleep && info.status !== "in_progress" && !info.pendingPermissions.length;
  const goesOnAt = (quiet && listed?.goesOnAt) || undefined;
  // It ended and nobody has looked: opening it here reads it, as a finished one.
  const failed = quiet && !goesOnSoon(goesOnAt) && listed?.turnFailed === true;
  return {
    id: tab.tabId,
    harness: info.harness,
    transport: info.transport,
    title: info.title,
    model: info.model,
    effort: info.effort,
    requestedModel: info.requestedModel,
    requestedEffort: info.requestedEffort,
    permissionMode: info.permissionMode,
    requestedPermissionMode: info.requestedPermissionMode,
    status: failed ? "completed" : statusShown(tab, asleep),
    markedUnread: tab.unread,
    ...(failed ? { turnFailed: true } : {}),
    ...(goesOnAt ? { goesOnAt } : {}),
    created: info.created,
    modified: info.modified,
    // A stopped workspace is read only from what was saved; nothing more is on its way.
    loadingHistory: !tab.historyRead && !asleep,
    // Whether the history is in at all, asleep or not: a Queued card's delivery is judged only against it (#1341).
    historyRead: tab.historyRead,
    // False only by the runtime's word with nothing logged either: an old history it has not checked also says false.
    ...(info.hasMessages ? { hasMessages: true } : info.hasMessages === false && !info.lastSeq ? { hasMessages: false } : {}),
    // The last reset (#1326), as a local tab keeps it: the notice over the chat, and Undo while the runtime can.
    ...(info.history ? { resetLogId: info.history } : {}),
    ...(info.reset?.undoable && info.history ? { resetBackupId: info.history } : {}),
    ...(info.reset?.turn != null ? { resetTurn: info.reset.turn } : {}),
    ...(info.reset?.filesRestored != null ? { resetFilesRestored: info.reset.filesRestored } : {}),
  };
}

/**
 * A cloud session by its key, `cloud:<orgId>:<workspaceId>:<sessionId>`.
 * Mounting it connects without waking: a stopped workspace stays stopped,
 * and its session is shown from the cache and checkpoints. Only an
 * interactive command (send, steer, a decision, a new terminal) wakes it,
 * once.
 */
export function useCloudSession(key: string): CloudSessionModel | null {
  // Provider names come from the descriptors the app has read (PRO-415): re-render when a list brings new ones.
  useCloudProviderDescriptors();
  const parsed = parseCloudWorkspaceKey(key);
  const orgId = parsed?.orgId ?? "";
  const workspaceId = parsed?.workspaceId ?? "";
  const runtimeSessionId = parsed?.sessionId ?? "";
  const workspaceKey = cloudWorkspaceKey(orgId, workspaceId);
  const scope = useMemo(() => ({ organizationId: orgId, workspaceId }), [orgId, workspaceId]);
  const catalog = useCloudCatalog();
  const { status } = useAccount();
  const item: CloudWorkspaceListItem | null = catalog.orgs[orgId]?.workspaces.find((candidate) => candidate.workspace.id === workspaceId) ?? null;
  const orgName = status.organizations?.find((org) => org.id === orgId)?.name ?? (status.identity?.organizationId === orgId ? status.identity.organization : null) ?? "Organization";
  const workspaceState = item?.workspace.state ?? null;
  const mailboxKinds = item?.workspace.agentCommandKinds ?? null;
  // #502: deleted, from here or elsewhere (a tombstone): nothing is left to connect to or wait for.
  const deletedHere = useCloudWorkspaceDeleted(orgId, workspaceId);
  // Deleted here while the list still shows it mid-delete counts too.
  const deleted = workspaceState === "destroyed" || (deletedHere && (!item || deletion(item) !== null));

  // The lease this view holds, and through it the workspace's connection of
  // now and that connection's own transport state. Both come from the
  // connection manager: when the workspace stops and someone else wakes it,
  // the manager replaces the connection, and this view follows to the new
  // client instead of keeping a closed one that still reads "connected".
  const [lease, setLease] = useState<CloudLease | null>(null);
  const connection = useSyncExternalStore<CloudWorkspaceConnection | null>(subscribeCloudConnections, () => lease?.current() ?? null, () => null);
  const state = useSyncExternalStore<WorkspaceConnectionState>(subscribeCloudConnections, () => lease?.state() ?? NOT_CONNECTED, () => NOT_CONNECTED);
  const managed = useCloudConnection(workspaceKey);
  const [error, setError] = useState<string | null>(null);
  const connected = state.state === "connected";
  const client = connection?.client ?? null;
  // Changes on every connect (a reconnect, a new runtime generation, a new
  // attachment): everything read or subscribed below is read and subscribed again.
  const connects = managed.connects;
  const generation = connected ? `${state.runtimeGeneration}:${state.runtimeEpoch ?? ""}:${connects}` : null;

  // PRO-30 access. While connected the runtime's word decides; while not, the
  // workspace list's, else the last access this desktop saw.
  //
  // The connection is kept while the runtime says role none: it costs
  // nothing, never wakes compute, and the runtime's `collab.you` upgrades it
  // the moment a share arrives. The list and the runtime may disagree (for a
  // few seconds after a share, or for as long as the runtime's member list is
  // stale); that never reconnects anything. Only a reconnect the API refuses
  // (`cloud_workspace_not_found`) closes the connection, and a list asked for
  // after that refusal reopens it.
  const collab = useCollab(workspaceKey);
  const listedRole = item?.workspace.you?.role ?? null;
  const listedApprove = item?.workspace.you?.canApprove ?? false;
  const knownUserId = collab.lastYou?.userId ?? "";
  const fromList = useMemo(
    () => (listedRole ? { ...listedYou({ role: listedRole, canApprove: listedApprove })!, userId: knownUserId } : null),
    [listedRole, listedApprove, knownUserId],
  );
  const liveYou = connected ? knownYou(state, collab) : null;
  const runtimeNone = connected && notShared(state, liveYou);
  const refusedNow = state.state === "reconnecting" && accessLostReason(state.reason);
  // The runtime gave this person a role in this view: none after that is a real loss.
  const sawRole = useRef<string | null>(null);
  if (connected && sharingKnown(liveYou) && liveYou.role !== "none") sawRole.current = workspaceKey;
  // The loss this view is looking at, kept with its workspace (the same view may show another one next).
  const [loss, setLoss] = useState<{ key: string; at: number; refused: boolean; transition: boolean } | null>(null);
  const held = loss?.key === workspaceKey ? loss : null;
  useEffect(() => {
    if (!runtimeNone && !refusedNow) return;
    setLoss((current) => {
      if (current?.key !== workspaceKey) return { key: workspaceKey, at: Date.now(), refused: refusedNow, transition: sawRole.current === workspaceKey };
      return refusedNow && !current.refused ? { ...current, refused: true } : current;
    });
  }, [runtimeNone, refusedNow, workspaceKey]);
  // What the list says, and whether it was asked for after the loss (D8: asked, not answered:
  // a list in flight when access ended still carries the old role).
  const listRequestedAt = catalog.orgs[orgId]?.requestedAt ?? null;
  const listShared = !!listedRole && listedRole !== "none";
  const listAfterLoss = !!held && listRequestedAt !== null && listRequestedAt > held.at;
  const refusedHeld = !!held?.refused;
  useEffect(() => {
    if (!held) return;
    // The runtime gives a role again (or has no sharing at all): the loss is over.
    const liveAgain = connected && !runtimeNone && (sharingKnown(liveYou) || !collabGranted(state));
    // Not connected: only a list asked for after the loss can say it is shared again.
    const listedAgain = !connected && !refusedNow && listShared && listAfterLoss;
    if (liveAgain || listedAgain) setLoss(null);
  }, [held, connected, runtimeNone, refusedNow, liveYou, state, listShared, listAfterLoss]);
  const you: WorkspaceYou | null = connected
    ? liveYou
    : held && !(listShared && listAfterLoss)
      ? { userId: knownUserId, role: "none", canApprove: false }
      : (fromList ?? collab.lastYou);
  const noAccess = accessLoss({ state, you, hadAccess: false }) !== null;
  // Presence, the lease bar and notes need the live runtime with collab/1, and access.
  const collabLive = connected && collab.available && !noAccess;
  // A loss began: read the list (the sidebar row locks or disappears), and
  // after a refusal close the connection, which would only retry `open`.
  const lossAt = held?.at ?? null;
  useEffect(() => {
    if (lossAt === null || !parsed) return;
    void refreshCloudCatalog(orgId);
  }, [lossAt, orgId]);
  useEffect(() => {
    if (!refusedHeld || !parsed) return;
    clearCollabAccess(workspaceKey);
    detachCloudTerminals(workspaceKey);
    closeCloudConnection({ orgId, workspaceId });
  }, [refusedHeld, workspaceKey, orgId, workspaceId]);

  // Connect without waking: a lease from the connection manager (CS-7), shared
  // with the sidebar's session list and kept for a few idle minutes after the
  // view goes, so switching between sessions of one workspace reuses it.
  useEffect(() => {
    // Refused for access: nothing is held or retried until a later list says otherwise. Deleted: never again.
    if (!parsed || refusedHeld || deleted) return;
    let cancelled = false;
    let held: CloudLease | null = null;
    setSelectedCloudConnection(workspaceKey);
    void retainCloudConnection({ orgId, workspaceId }, "connect")
      .then((next) => {
        if (cancelled) return next.release();
        held = next;
        setLease(next);
      })
      .catch((e: unknown) => !cancelled && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      cancelled = true;
      if (held) {
        // The shells keep running in the workspace; their views stay for next time.
        detachCloudTerminals(workspaceKey);
        held.release();
      }
      setSelectedCloudConnection(null);
      // A wake asked for from here is forgotten with the view: the next send may ask again.
      clearCloudWake(workspaceKey);
      setLease(null);
    };
  }, [orgId, workspaceId, refusedHeld, deleted]);
  // Connected (again): a later stop needs a new wake.
  useEffect(() => {
    if (generation) clearCloudWake(workspaceKey);
  }, [generation, workspaceKey]);

  // What the list says of the machine, for the connection manager: when it
  // runs again after a stop (someone else woke it), the manager attaches this
  // view's connection afresh. Only ever a `connect`.
  const listRunning = !!item && machineRunning(item);
  const listStopping = !!item && stopping(item);
  const listStarting = !!item && machineStarting(item);
  const listReachable = !!item && machineReachable(item);
  const listFailedStart = item ? failedStart(item) : null;
  const listAt = catalog.orgs[orgId]?.requestedAt ?? null;
  useEffect(() => {
    if (!parsed || !item) return;
    noteCloudWorkspaceListed({ orgId, workspaceId }, { running: listRunning, starting: listStarting, reachable: listReachable, failedStart: listFailedStart, at: listAt ?? 0 });
  }, [orgId, workspaceId, !!item, listRunning, listStarting, listReachable, listFailedStart, listAt, lease]);
  // The transport says stopped while the list says running: one of them is
  // stale. Read the list again; a list asked for after the transport stopped
  // decides (the manager then attaches again, with backoff).
  const disagrees = state.state === "suspended" && listRunning;
  useEffect(() => {
    if (disagrees && parsed) void refreshCloudCatalog(orgId);
  }, [disagrees, orgId]);

  // Agent tabs: the cache and checkpoint metadata first (never wakes), then the runtime's own list.
  const agents = useCloudAgents(scope);
  useEffect(() => {
    if (!parsed) return;
    void loadCloudAgents(scope);
    return () => void flushCloudAgentCache(scope);
  }, [scope]);
  // A tab known only from checkpoint metadata may belong here: its checkpoint says.
  const placeholders = agents.tabs.filter((tab) => tab.placeholder).map((tab) => tab.tabId).join(",");
  useEffect(() => {
    if (!placeholders) return;
    for (const tabId of placeholders.split(",").slice(0, 20)) void refreshFromCheckpoint(scope, tabId).catch(() => undefined);
  }, [placeholders, scope]);
  // On every connect, and when access comes back on a connection that was
  // kept: the runtime's own tab list decides each tab's status, and a tab
  // whose transcript fell behind while away catches up from its checkpoint.
  // A turn that finished meanwhile is never left "Working".
  const access = useRef({ none: noAccess, regained: 0 });
  if (access.current.none !== noAccess) {
    if (!noAccess) access.current.regained++;
    access.current.none = noAccess;
  }
  const regained = access.current.regained;
  useEffect(() => {
    if (!generation || !client) return;
    let cancelled = false;
    const stop = watchLiveTabs(scope, client);
    void reconcileCloudAgents(scope, client).catch((e: unknown) => !cancelled && setError(e instanceof Error ? e.message : String(e)));
    startOutboxPolling(scope);
    return () => {
      cancelled = true;
      stop();
      // What the runtime said is last known from here on: a checkpoint may be newer.
      markCloudAgentsOffline(scope);
    };
  }, [generation, client, scope, regained]);

  // The runtime's session index: its title, branch and active tab.
  const [runtimeSession, setRuntimeSession] = useState<RuntimeSession | null>(null);
  useEffect(() => {
    if (!generation || !client) return;
    let cancelled = false;
    const pick = (sessions: RuntimeSession[]) => {
      const found = sessions.find((candidate) => candidate.id === runtimeSessionId);
      if (!cancelled && found) setRuntimeSession(found);
    };
    const stop = client.onSessions(pick);
    void client.listSessions().then(pick, () => undefined);
    return () => {
      cancelled = true;
      stop();
    };
  }, [generation, client, runtimeSessionId]);

  // Terminals: this session's, once connected. Nothing is created unasked.
  const { resolvedMode } = useTheme();
  const mode = useRef(resolvedMode);
  mode.current = resolvedMode;
  const terminalBase = useCallback(() => createTerminal(mode.current), []);
  const terminalStore = useCloudTerminals(workspaceKey);
  const allTerminals = terminalStore.terminals;
  const terminals = useMemo(() => sessionTerminals(allTerminals, runtimeSessionId), [allTerminals, runtimeSessionId]);
  useEffect(() => {
    // Without access there is no terminal to list: what this window held was dropped with it, and is not read back.
    if (!generation || !client || noAccess) return;
    void syncCloudTerminals(workspaceKey, client, terminalBase).catch(() => undefined);
    // A terminal someone else opens or closes shows here without reopening the session.
    return followCloudTerminals(workspaceKey, client, terminalBase);
  }, [generation, client, workspaceKey, terminalBase, noAccess]);

  // Presence, notes and leases of a shared workspace (PRO-30), per connection.
  // A live runtime without collab/1 has no sharing: the attachment's
  // authority decides, as before.
  useEffect(() => {
    if (!generation || !client) return;
    return startCollab(workspaceKey, client);
  }, [generation, client, workspaceKey]);

  const runtimeModels = useRuntimeModels(cloudAsleep(state, workspaceState) ? null : client);
  const agentList = runtimeModels?.agents ?? DEFAULT_AGENTS;

  // Whether this person ever had the session: a role seen in this view, or its conversation kept on this desktop.
  const authority = connected ? state.authority : (item?.workspace.authority ?? null);
  // A manage attachment manages only while this person is still a manager
  // (a demoted admin's may linger until the runtime closes it).
  const manage = connected && state.authority === "manage" && (!sharingKnown(you) || you.role === "manager");

  // Only this session's: after a switch the last one read may still be the previous session's.
  const ownSession = runtimeSession?.id === runtimeSessionId ? runtimeSession : null;
  // Where the session works: its own worktree, else the workspace's folder.
  const place = sessionPlace(ownSession);
  const checkout = place.kind === "worktree" ? place.repo : null;

  // Git: the workspace's repositories, one at a time; the session's worktree first.
  const [repositories, setRepositories] = useState<RemoteRepository[] | null>(null);
  const [repositoriesError, setRepositoriesError] = useState<string | null>(null);
  const [repoRetryNonce, setRepoRetryNonce] = useState(0);
  const retryRepositories = useCallback(() => {
    setRepoRetryNonce((n) => n + 1);
  }, []);
  const [picked, setPicked] = useState<string | null>(null);
  useEffect(() => setPicked(null), [runtimeSessionId]);
  useEffect(() => {
    if (!generation || !client) {
      setRepositoriesError(null);
      return;
    }
    let cancelled = false;
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = () => {
      void listRepositories(client, checkout ?? undefined)
        .then((found) => {
          if (cancelled) return;
          if (timer !== undefined) {
            clearTimeout(timer);
            timer = undefined;
          }
          setRepositories(found);
          setRepositoriesError(null);
        })
        .catch((e: unknown) => {
          if (cancelled) return;
          setRepositoriesError(e instanceof Error ? e.message : String(e));
          if (client.connection.state !== "connected") return;
          const delay = Math.min(REPO_RETRY_MAX_MS, REPO_RETRY_INITIAL_MS * 2 ** attempt);
          attempt++;
          timer = setTimeout(() => {
            timer = undefined;
            if (!cancelled && client.connection.state === "connected") load();
          }, delay);
        });
    };
    load();
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [generation, client, checkout, repoRetryNonce]);

  // Re-check a connected cloud session when returning to the app or waking from sleep,
  // without ever waking a disconnected or asleep VM.
  useEffect(() => {
    if (!generation || !client) return;
    let cancelled = false;
    const stop = onAppResume(() => {
      if (cancelled || client.connection.state !== "connected") return;
      void reconcileCloudAgents(scope, client).catch((e: unknown) => !cancelled && setError(e instanceof Error ? e.message : String(e)));
      setRepoRetryNonce((n) => n + 1);
    });
    return () => {
      cancelled = true;
      stop();
    };
  }, [generation, client, scope]);
  const repository = shownRepository(repositories, place, picked);
  // An older runtime names no worktree: what is shown is the workspace's own folder, which this session does not
  // work in, so nothing is changed there on its behalf.
  const mayWrite = manage && place.kind !== "unnamed";
  const gitSource = useMemo(
    () => (connected && client && repository ? cloudGitSource({ workspaceKey, remote: new RemoteGit(client, repository), canWrite: mayWrite, author: desktopGitIdentity }) : undefined),
    [connected, client, repository, workspaceKey, mayWrite],
  );

  // Files: through the runtime's fs/1, read-only unless this attachment manages it.
  // The runtime names the worktree; the session entry below never does (its `cwd` is a display root).
  const worktreeName = ownSession?.worktreeName ?? null;
  const worktreePath = ownSession?.cwd ?? "";
  const removesWorktrees = manage && !!client?.hasCapability("workspace/1");
  const removableWorkspace = useMemo<RemovableWorkspace | undefined>(
    () =>
      client && removesWorktrees && worktreeName
        ? {
            host: cloudWorkspaceHost({ orgId, workspaceId, workspaceKey, sessionId: runtimeSessionId, sessionKey: key, client }),
            projectPath: workspaceKey,
            path: worktreePath,
            name: worktreeName,
          }
        : undefined,
    [client, removesWorktrees, worktreeName, worktreePath, orgId, workspaceId, workspaceKey, runtimeSessionId, key],
  );
  const filesBase = checkout ?? "";
  const filesKey = filesBase ? `${workspaceKey}/${filesBase}` : workspaceKey;
  const filesGone = place.kind === "gone";
  const fileSource = useMemo(
    () => (connected && client && !filesGone ? cloudFileSource(filesKey, client, !mayWrite, filesBase) : undefined),
    [connected, client, filesGone, filesKey, mayWrite, filesBase],
  );
  useEffect(() => {
    if (!fileSource) return;
    const unregister = registerFileSource(fileSource);
    return () => {
      unregister();
      fileSource.dispose();
    };
  }, [fileSource]);

  const listDeleting = item ? deletion(item) === "running" : false;
  const asleep = !listDeleting && cloudAsleep(state, workspaceState);
  // Stopped: its terminals' views keep their picture and nothing else, so looking at one says nothing to anyone.
  useEffect(() => {
    if (asleep) quietCloudTerminals(workspaceKey);
  }, [asleep, workspaceKey]);
  // The header chip: Live only while the transport is up, never for a stopped workspace, and monotonic while this desktop wakes it.
  // Starting only while the list says the machine is coming up (a launch, a resume); else this window is just attaching.
  const starting = workspaceStarting(item);
  const wakeFloor = useRef(0);
  if (!(managed.woke || starting) || state.state === "connected") wakeFloor.current = 0;
  const chip = cloudConnectionChip(state, workspaceState, {
    woke: managed.woke,
    wakeFloor: wakeFloor.current,
    starting,
    stopping: listStopping,
    deleting: listDeleting,
    reattaching: managed.reattaching,
  });
  if ((managed.woke || starting) && chip.label === CONNECTING_LABEL) wakeFloor.current = 1;
  const unavailable = workspaceUnreachable(state, workspaceState) ? unreachableReason(item, state) : null;
  // #1291: the same state, for the line under a queued message.
  const workspaceStatus = cloudWorkspaceStatus(chip);
  const comingUp = cloudComingUp(asleep, workspaceStatus, !!item && resumeFailed(item));
  // Woken and back: the list still says stopped until it is read again.
  const wokeLive = managed.woke && state.state === "connected";
  useEffect(() => {
    if (wokeLive && workspaceState === "suspended") void refreshCloudCatalog(orgId);
  }, [wokeLive, workspaceState, orgId]);
  // One wake however many surfaces ask (the composer, the header, a new terminal).
  const wake = useCallback(async () => {
    const lease = await wakeCloudConnection({ orgId, workspaceId });
    lease.release();
  }, [orgId, workspaceId]);

  // Keep fast-changing tab & outbox snapshots in a ref so streaming turns and outbox polls
  // never recreate the backend object and thrash Composer/TabView callbacks.
  const agentsRef = useRef(agents);
  agentsRef.current = agents;
  const readOutbox = useCallback(() => agentsRef.current.outbox, []);
  const followUps = useCallback(
    (tabId: string) => agentsRef.current.tabs.find((tab) => tab.tabId === tabId)?.info.followUps ?? [],
    [],
  );
  const followUpsPaused = useCallback((tabId: string) => !!agentsRef.current.tabs.find((tab) => tab.tabId === tabId)?.info.followUpsPaused, []);
  const settingsNotice = useCallback(
    (tabId: string) => {
      const tab = agentsRef.current.tabs.find((candidate) => candidate.tabId === tabId);
      return tab?.settingsIgnored ? ("ignored" as const) : tab?.pendingConfig ? ("pending" as const) : null;
    },
    [],
  );
  // PRO-86: whether the runtime serves agent terminals; its last word outlives the connection.
  const agentPty = agentPtyServed(workspaceKey, connected && client ? client.hasCapability("agent-pty/1") : null);
  const agentProcess = useCallback((tabId: string) => {
    const tab = agentsRef.current.tabs.find((candidate) => candidate.tabId === tabId);
    return tab ? terminalProcess(tab.info) : null;
  }, []);
  // PRO-110: what the runtime says of the tab's agent's sign-in, for the notice over the tab.
  const signIn = useCallback((tabId: string) => agentsRef.current.tabs.find((tab) => tab.tabId === tabId)?.info.signIn ?? null, []);
  // PRO-200: which login the tab's agent started with, for the usage-limit card.
  const agentLogin = useCallback((tabId: string) => agentsRef.current.tabs.find((tab) => tab.tabId === tabId)?.info.login ?? null, []);
  const historyError = useCallback((tabId: string) => agentsRef.current.tabs.find((tab) => tab.tabId === tabId)?.historyError ?? null, []);
  const backend = useMemo(
    () =>
      cloudSessionBackend({
        key,
        workspaceKey,
        scope,
        sessionId: runtimeSessionId,
        state,
        client,
        workspaceState,
        authority,
        outbox: readOutbox,
        followUps,
        followUpsPaused,
        mailboxKinds,
        workspaceStatus,
        comingUp,
        wake,
        you,
        collabClient: collabLive ? client : null,
        settingsNotice,
        connects,
        agentPty,
        terminalBase,
        agentProcess,
        signIn,
        agentLogin,
        historyError,
        checkoutPath: worktreePath || null,
      }),
    [key, workspaceKey, scope, runtimeSessionId, state, client, workspaceState, authority, readOutbox, followUps, followUpsPaused, mailboxKinds, workspaceStatus, comingUp, wake, you, collabLive, settingsNotice, connects, agentPty, terminalBase, agentProcess, signIn, agentLogin, historyError, worktreePath],
  );

  const ownTabs = useMemo(() => {
    const listed = new Set(runtimeSession?.tabs.map((tab) => tab.id) ?? []);
    return agents.tabs.filter((tab) => !tab.placeholder && (tab.info.sessionId === runtimeSessionId || listed.has(tab.tabId)));
  }, [agents.tabs, runtimeSession, runtimeSessionId]);

  // Not connected, yet a tab still reads as working from what was last known
  // (a slow attach, a relay outage): its checkpoint says whether the turn
  // finished meanwhile. Reading a checkpoint never connects or wakes anything.
  const lastKnownWorking =
    !connected && !asleep ? ownTabs.filter((tab) => tab.info.status === "in_progress" || tab.info.status === "waiting").map((tab) => tab.tabId).join(",") : "";
  useEffect(() => {
    if (!lastKnownWorking) return;
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout>;
    const check = () => {
      for (const tabId of lastKnownWorking.split(",").slice(0, 20)) void refreshFromCheckpoint(scope, tabId).catch(() => undefined);
      timer = setTimeout(check, ACCESS_POLL_MS[Math.min(attempt++, ACCESS_POLL_MS.length - 1)]);
    };
    check();
    return () => clearTimeout(timer);
  }, [lastKnownWorking, scope]);

  const root = (filesBase ? `${cloudWorkspaceRoot(orgId, workspaceId)}/${filesBase}` : cloudWorkspaceRoot(orgId, workspaceId)) as RemotePath;
  const repo = item ? repositoryOf(item, catalog.createMemory) : null;
  // A workspace gone from this person's list (made private again, unshared)
  // keeps the names their sidebar showed for it; one never listed has a neutral one.
  const lastKnown = item ? null : lastKnownWorkspace(workspaceId);
  const workspaceName = item?.workspace.name ?? lastKnown?.name ?? "Cloud VM";
  const projectName = repo?.fullName ?? repo?.identity.split("/").slice(1).join("/") ?? lastKnown?.project ?? workspaceName;
  const firstTitle = ownTabs.find((tab) => tab.info.title)?.info.title;
  // "Removed" needs a real transition: a role the runtime gave in this view, or the
  // session's conversation kept on this desktop. A first connect is never one.
  const hadAccess = sawRole.current === workspaceKey || !!held?.transition || ownTabs.length > 0;
  // The list's "shared" is believed unless this view watched the access end after that list was asked for.
  const transition = held ? held.transition : sawRole.current === workspaceKey;
  const listSharedTrusted = listShared && (!transition || listAfterLoss);
  const [, graceTick] = useState(0);
  const disagreeingMs = held ? Date.now() - held.at : 0;
  const locked: SessionLock | null = deleted ? "deleted" : accessLoss({ state, you, hadAccess, listShared: listSharedTrusted, disagreeingMs });
  // "Checking access…" becomes "not shared yet" when the grace period ends.
  useEffect(() => {
    if (locked !== "checking") return;
    const timer = setTimeout(() => graceTick((n) => n + 1), Math.max(0, ACCESS_GRACE_MS - disagreeingMs) + 50);
    return () => clearTimeout(timer);
  }, [locked, lossAt]);
  // While the lock pane shows, the list is read again with backoff (5 s up to
  // 30 s), so a share made meanwhile unlocks within seconds even where no
  // connection can tell (a refused or stopped workspace). Only a list.
  // A deleted workspace has no access to come back.
  const pollAccess = !!locked && locked !== "deleted";
  useEffect(() => {
    if (!pollAccess || !parsed) return;
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout>;
    const next = () => {
      timer = setTimeout(() => {
        attempt++;
        if (typeof document === "undefined" || document.visibilityState !== "hidden") void refreshCloudCatalog(orgId);
        next();
      }, ACCESS_POLL_MS[Math.min(attempt, ACCESS_POLL_MS.length - 1)]);
    };
    next();
    return () => clearTimeout(timer);
  }, [pollAccess, orgId]);
  const session = useMemo<SessionEntry>(
    () => ({
      id: key,
      rowStatus: connected && !locked ? runtimeSession?.rowStatus : undefined,
      projectPath: repo ? `cloud:${orgId}:${repo.identity}` : workspaceKey,
      cwd: root,
      branch: runtimeSession?.branch ?? item?.workspace.launch?.workBranch ?? null,
      baseRef: null,
      worktreeName: null,
      worktreeRemoved: false,
      // Nothing of a workspace this person may not open is named; until a session has a title it goes by its workspace.
      title: locked ? workspaceName : runtimeSession?.title || firstTitle || workspaceName,
      created: runtimeSession?.created ?? ownTabs[0]?.info.created ?? "",
      modified: runtimeSession?.modified ?? ownTabs[0]?.info.modified ?? "",
      archived: runtimeSession?.archived ?? false,
      pinned: runtimeSession?.pinned ?? false,
      issue: locked ? undefined : runtimeSession?.issue ?? undefined,
      // A tab added to the session has no title of its own until its first message: it reads as its agent.
      tabs: locked
        ? NO_TABS
        : ownTabs.map((tab, index) => ({
            ...tabEntry(tab, asleep, runtimeSession?.tabs.find((listed) => listed.id === tab.tabId)),
            title: cloudTabTitle(tab.info.title, runtimeSession?.title, runtimeSession?.tabs.length ? runtimeSession.tabs[0].id === tab.tabId : index === 0),
          })),
      activeTab: locked ? null : (runtimeSession?.activeTab ?? null),
    }),
    [key, connected, repo?.identity, orgId, workspaceKey, root, runtimeSession, item?.workspace.launch?.workBranch, firstTitle, ownTabs, asleep, locked, workspaceName],
  );

  // Who would manage once it runs: the role when sharing says (PRO-30), else what opening would grant.
  const wouldManage = sharingKnown(you) ? you.role === "manager" : authority !== "participate";
  const canWakeForTerminal = asleep && !connected && !backend.readOnlyReason && wouldManage;
  const openTerminal = useCallback(
    async (options: { wake?: boolean } = {}) => {
      if (backend.readOnlyReason) throw new Error(backend.readOnlyReason);
      let target = client && connected ? client : null;
      if (!target) {
        if (!options.wake || !asleep) throw new Error("Terminals open once the VM is connected.");
        // Never wake compute for someone who could not open the terminal anyway.
        if (!canWakeForTerminal) throw new Error("View only: opening terminals needs a VM admin.");
        // Chosen explicitly on a stopped workspace: one wake, then the terminal once it runs.
        const lease = await wakeCloudConnection({ orgId, workspaceId });
        try {
          // The lease's client of now: a workspace that came back has a new one.
          target = await waitCloudConnected(lease, undefined, { whileStarting: true });
        } catch (error) {
          if (!(error instanceof CloudStartFailed)) throw error;
          throw new Error(`The VM did not start, so no terminal was opened.${error.refused ? ` ${lifecycleErrorMessage(error.refused)}` : ""}`);
        } finally {
          lease.release();
        }
      }
      const live = target.connection;
      if (live.state !== "connected" || live.authority !== "manage" || (sharingKnown(live.you) && live.you.role !== "manager")) {
        throw new Error("View only: this attachment cannot open terminals.");
      }
      const terminal = await createCloudTerminal(workspaceKey, target, { cols: 100, rows: 30 }, terminalBase, { sessionId: runtimeSessionId });
      selectSessionTab(key, { kind: "terminal", id: terminal.id });
    },
    [backend.readOnlyReason, client, connected, asleep, canWakeForTerminal, orgId, workspaceId, workspaceKey, terminalBase, runtimeSessionId, key],
  );

  const openLocalTerminal = useCallback(async () => {
    const rootDir = await ensureCloudSyncReady({ orgId, workspaceId });
    const existingLocal = getTerminalState().panes.filter((pane) => pane.sessionId === key && !pane.hidden);
    const title = existingLocal.length === 0 ? "Local terminal" : `Local terminal ${existingLocal.length + 1}`;
    await openLocalPty(key, rootDir, 100, 30, { title });
  }, [orgId, workspaceId, key]);

  const addAgentTab = useCallback(
    async (params: { agent: string; model?: string; effort?: string | null; mode?: string }) => {
      if (backend.readOnlyReason) throw new Error(backend.readOnlyReason);
      if (!client || !connected) throw new Error("Agent tabs are added once the VM is connected.");
      const nativeCodex = (await experimental.nativeCodexFor(params.agent)) || undefined;
      const added = await client.addSessionTab(runtimeSessionId, { ...params, nativeCodex });
      await syncLiveTabs(scope, client).catch(() => undefined);
      if (added.session) setRuntimeSession(added.session);
      selectSessionTab(key, { kind: "agent", id: added.tabId });
    },
    [backend.readOnlyReason, client, connected, runtimeSessionId, scope, key],
  );

  const closeBlockedReason = backend.readOnlyReason ?? (manage ? null : CLOSE_NEEDS_MANAGER);
  const closeTab = useCallback(
    async (tab: SelectedSessionTab) => {
      if (tab.kind === "terminal" && getTerminalState().panes.some((pane) => pane.id === tab.id)) {
        return closeTerminal(tab.id);
      }
      if (closeBlockedReason) throw new Error(closeBlockedReason);
      if (tab.kind === "terminal") return closeCloudTerminal(workspaceKey, connected ? client : null, tab.id);
      if (tab.kind !== "agent") return;
      if (!client || !connected) throw new Error("Agent tabs close once the VM is connected.");
      await closeCloudAgentTab(scope, tab.id, client);
      await syncLiveTabs(scope, client).catch(() => undefined);
    },
    [closeBlockedReason, client, connected, scope, workspaceKey],
  );
  // Every tab of the session the runtime holds is known here: its live list of agent tabs, and its shells.
  // The cache being loaded is not enough (#1379): it may be empty or unreadable, and then no tab is "not live".
  const tabsListed = connected && !locked && agents.liveListed && !!terminalStore.listed && ownTabs.every((tab) => tab.source === "live");

  const recheckAccess = useCallback(() => {
    // An older server's list says nothing about roles: only connecting again can tell.
    if (!listedRole) {
      forgetCollabAccess(workspaceKey);
      setLoss(null);
    }
    void refreshCloudCatalog(orgId);
  }, [listedRole, workspaceKey, orgId]);

  if (!parsed || !parsed.sessionId) return null;
  return {
    backend,
    session,
    orgId,
    workspaceId,
    workspaceKey,
    root,
    projectName,
    workspaceName,
    // Where it ran, as last listed, once it has left the list (deleted, unshared).
    location: { provider: cloudProviderName(item?.workspace.provider ?? lastKnown?.provider), org: orgName },
    connection: chip,
    connected,
    unavailable,
    manage,
    collab: { key: workspaceKey, you, live: collabLive, notShared: !!locked },
    locked,
    recheckAccess,
    mayControlTerminals: manage || (collabLive && canTypeInTerminals(you)),
    canWakeForTerminal,
    asleep,
    comingUp,
    terminals: locked ? NO_TERMINALS : terminals,
    openTerminal,
    openLocalTerminal,
    addAgentTab,
    closeTab,
    closeBlockedReason,
    tabsListed,
    // session.addTab is a manager's (the runtime refuses anyone else).
    canAddTabs: manage && !!client?.hasCapability("session/2"),
    agents: agentList,
    client,
    terminalBase,
    repositories,
    repositoriesError,
    retryRepositories,
    repository,
    selectRepository: setPicked,
    checkout: locked ? "workspace" : place.kind,
    gitSource: locked ? undefined : gitSource,
    fileSource: locked ? undefined : fileSource,
    removableWorkspace: locked ? undefined : removableWorkspace,
    checkoutPath: locked || !worktreePath ? null : worktreePath,
    // While connected the runtime's word; while not, whoever would manage it once it runs, or an approving driver.
    ports: { offered: !locked && mayUsePreviews(connected ? manage : wouldManage, you), state, connectionId: connection?.connectionId?.() ?? null },
    error,
  };
}
