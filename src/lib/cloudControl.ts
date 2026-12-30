import { startWorkspaceSshProxy } from "@/lib/cloudSsh";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { GOES_ON_KNOWN_MS, goesOnByItself } from "@terminalx/portable/goesOn";
import { sessionStatus } from "@terminalx/portable/sessionStatus";
import { api, type CloudWorkspaceListItem } from "@/lib/api";
import { getAccount } from "@/lib/account";
import { resolveCloudAttention } from "@/lib/cloudAttention";
import { getTabLog, lastSeq } from "@/lib/agentEvents";
import { WORKSPACE_STOPPED, type AgentTabInfo, type OutboxEntry } from "@/lib/cloudAgentApi";
import { configureCloudAgentTab, getCloudAgents, holdCloudAgentTabMode, loadCloudAgents, refreshFromCheckpoint, relistCloudCheckpoints, syncLiveTabs, type CloudAgentTab } from "@/lib/cloudAgents";
import {
  applyCloudSnapshot,
  cloudOrgArg,
  cloudOrganizations,
  findCloudWorkspace,
  getCloudCatalog,
  liveCloudOrgIds,
  placeCloudProjects,
  refreshCloudCatalog,
  relistCloudCatalog,
  resumeCloudWorkspace,
} from "@/lib/cloudCatalog";
import { LIFECYCLE_ADMIN_REASON, NEW_SESSION_ADMIN_REASON, NOT_SHARED_REASON, effectiveYou, getCollab, listedYou, mayConfigure, tabGate, workspaceAuthority } from "@/lib/cloudCollab";
import { cloudConnectionInfo, connectedCloudClient, retainCloudConnection, waitCloudConnected, wakeCloudConnection, type CloudLease } from "@/lib/cloudConnections";
import { failureMessage, PHASES, phaseOf, RUNTIME_NOT_PICKED_UP, runtimeNotPickedUp, settled } from "@/lib/cloudCreate";
import { getCloudDashboard, type CloudDashboardSession } from "@/lib/cloudDashboard";
import { archiving, deletion, isArchived, isOpen, lifecycleErrorMessage, machineRunning, resuming, stopping } from "@/lib/cloudLifecycle";
import { confirmCloudCreate, planCloudStart, prepareCloudCreate, startInWorkspace, type CloudIssueOutcome, type CloudSessionRequest } from "@/lib/cloudNewSession";
import { cloudPipelineSettings, pipelineLaunchDefaults } from "@/lib/issuePipeline";
import { issueWorktreeName } from "@/lib/issueSession";
import { personName } from "@/lib/cloudPeople";
import { deriveCloudActivity } from "@/lib/cloudRowState";
import { cloudAgentRan, liveGoesOnAt } from "@/lib/cloudSessions";
import { mayStartCloudSessions } from "@/lib/multiOrg";
import { cloudControlNative } from "@/lib/cloudControlNative";
import { getPrefs } from "@/lib/prefs";
import { defaultLaunchForAgent, launchDefaults } from "@/lib/useSessionAgent";
import { getCloudPins } from "@/lib/cloudPins";
import { FIRST_RUN_PERMISSION_MODE, pickerMode } from "@/lib/models";
import { recoveryFromEvents } from "@/lib/recovery";
import { cloudAsleep, cloudSessionBackend } from "@/lib/sessionBackend";
import type { AgentEvent, RecoveryKind } from "@/types/events";
import { cloudWorkspaceKey, isCloudKey, parseCloudWorkspaceKey, type CloudProject } from "@/types/target";
import { noteTeamArtifact, teamArtifactOrgs, teamArtifactsApi, type TeamArtifactContentType, type TeamArtifactExpect } from "@/lib/teamArtifacts";
import type { RuntimeIssueRef, WorkspaceConnectionState, WorkspaceYou } from "@terminalx/portable/workspace";

/**
 * Cloud workspaces for the `terminalx` CLI (PRO-40). The control socket
 * hands a `cloud.*` command to this window (`cloud_control_request`), and the
 * answer goes back with `cloud_control_reply`.
 *
 * Every command runs through what the app itself uses, so the CLI can do
 * exactly what the signed-in person can do in the window and nothing more:
 *
 * - Lists come from the catalog and this desktop's caches. Nothing attaches,
 *   resumes or wakes: looking never costs money.
 * - `read` shows the transcript kept here, caught up from the encrypted
 *   checkpoint. It never wakes a stopped workspace.
 * - `read`, `send` and `wait` on a session this desktop holds no tab of yet
 *   (one the CLI just started) look it up as opening it in the app does: a
 *   running workspace's runtime is asked over a connection that never
 *   resumes, a stopped one's checkpoints are read.
 * - `send` goes through the same session backend as the composer
 *   (`cloudSessionBackend`): the same role and lease rules, the mailbox, and
 *   one wake of a stopped workspace, because sending is the explicit action.
 * - `sessions.create` follows the new-session form: a running workspace takes
 *   the session; a stopped one is only woken with `wake`, and a new machine is
 *   only created with `confirmSpend`.
 * - `stop` and `resume` are the workspace menu's: offered to whoever manages
 *   the workspace (its creator, or an organization owner or admin; PRO-73),
 *   and the server enforces the same.
 */

export const CLOUD_CONTROL_VERSION = 1;

/**
 * Who is on the other end of the socket. The control socket is opened with
 * the app's launch token, and every agent tab the app starts is given that
 * token, so a `cloud.*` command may come from an agent and not from the
 * person. Across every organization they belong to it could list workspaces,
 * read transcripts kept here, send (which resumes and bills a stopped
 * workspace), stop, resume, and create a machine. The flags the CLI asks for
 * (`--yes`, `--wake`, `--confirm-spend`) are passed by that same caller, so
 * they are no check on it.
 *
 * Two answers to that are built, and they compose. This one constant
 * chooses what ships (the owner's decision, PRO-40):
 *
 * - `"both"` (what ships; the owner's decision of 2026-10-04): every
 *   cloud command is refused until the person turns on "Let agents in local
 *   sessions control cloud workspaces" in Settings (off by default), AND
 *   with it on, routine compute is authorized without another dialog.
 *   This includes stopping and resuming existing workspaces.
 * - `"setting"`: the setting alone. Once on, the commands run as asked.
 * - `"confirm"`: the question in the window alone, with no setting.
 *
 * Both parts are enforced in native code (`cloud_control.rs`), not only here:
 * the control socket reads the switch itself and refuses `cloud.*` before
 * this window hears of it, and the question is a native dialog whose default
 * button refuses, that computer use cannot act on while it is open, and that
 * is not shown again for a while after a refusal. The policy below still
 * decides what this module asks and when.
 */
export type CloudControlPolicy = "both" | "setting" | "confirm";
export const CLOUD_CONTROL_POLICY: CloudControlPolicy = "both";
let policy: CloudControlPolicy = CLOUD_CONTROL_POLICY;
/** For tests: run under another option. */
export function setCloudControlPolicy(next: CloudControlPolicy = CLOUD_CONTROL_POLICY) {
  policy = next;
}

/** Whether the shipped policy has the Settings switch. */
export const CLOUD_CONTROL_HAS_SETTING = (CLOUD_CONTROL_POLICY as CloudControlPolicy) !== "confirm";

export const CLOUD_CONTROL_SETTING = "Let agents in local sessions control cloud VMs";

/**
 * The person's switch, as native code last said it. It lives in a file the
 * control socket reads itself (it refuses `cloud.*` while off, before this
 * window is asked anything); this copy is for `status` and for the same
 * refusal here, should a request arrive by another way.
 */
let settingOn = false;
let settingRevision = 0;
const settingListeners = new Set<() => void>();

export function cloudControlEnabled(): boolean {
  return settingOn;
}

export function subscribeCloudControlSetting(listener: () => void): () => void {
  settingListeners.add(listener);
  return () => settingListeners.delete(listener);
}

/** What native code says the switch is (read at boot, and after it was changed). Also how tests set it. */
export function setCloudControlEnabled(enabled: boolean) {
  // Even a repeated disable invalidates reads started before this update.
  settingRevision++;
  if (settingOn === enabled) return;
  settingOn = enabled;
  for (const listener of [...settingListeners]) listener();
}

/** Read the switch from native code. Off when it cannot be read. */
export async function loadCloudControlSetting(): Promise<boolean> {
  const revision = ++settingRevision;
  const enabled = (await cloudControlNative.setting().catch(() => false)) === true;
  // A newer refresh or local update owns the cache. This stale read grants nothing.
  if (revision !== settingRevision) return false;
  setCloudControlEnabled(enabled);
  return enabled;
}

/** Why a question was not answered with "yes", in words the person or a caller can act on. */
export function refusalWords(answer: string): { message: string; recovery: string } {
  if (answer.startsWith("backoff:")) {
    const minutes = Math.max(1, Math.ceil(Number(answer.slice("backoff:".length)) / 60));
    return {
      message: "A request like this was refused or left unanswered in the TerminalX window a moment ago, so the person is not asked again yet.",
      recovery: `Do not retry now. Ask the person, or try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`,
    };
  }
  if (answer === "busy") return { message: "Another request is waiting for the person's answer in the TerminalX window.", recovery: "Do not retry now: ask the person to answer the question on their screen." };
  if (answer === "expired") return { message: "The person did not answer in the TerminalX window in time, so the request was dropped. Answering it later does nothing.", recovery: "Do not retry in a loop: ask the person, then run the command again." };
  return { message: "The request was refused in the TerminalX window.", recovery: "Do not retry: ask the person instead." };
}

/**
 * The Settings switch. Turning it on is confirmed by the person in a native
 * dialog, which this window cannot answer; the result is what it then is,
 * and when it did not turn on, the reason to show beside the switch.
 */
export async function requestCloudControlSetting(enabled: boolean): Promise<{ enabled: boolean; reason: string | null }> {
  const change = await cloudControlNative.setSetting(enabled).catch(() => null);
  if (!change) return { enabled: settingOn, reason: "The setting could not be changed. Try again." };
  setCloudControlEnabled(change.enabled);
  if (!enabled || change.enabled || !change.refused) return { enabled: settingOn, reason: null };
  const words =
    change.refused === "declined"
      ? "Not turned on: you refused the confirmation."
      : change.refused === "expired"
        ? "Not turned on: the confirmation was not answered in time."
        : change.refused === "busy"
          ? "Not turned on: another TerminalX question is waiting for your answer. Answer it first."
          : `Not turned on: a confirmation was refused or left unanswered a moment ago. ${refusalWords(change.refused).recovery.replace("Do not retry now. Ask the person, or try", "Try")}`;
  return { enabled: settingOn, reason: words };
}

/** With the setting: nothing of the cloud is reachable from the command line until the person allows it. */
function allowed(): boolean {
  return policy === "confirm" || settingOn;
}

function assertAllowed(granted = allowed()) {
  if (!granted) {
    throw new CloudControlError("cloud_control_disabled", "Cloud workspaces cannot be used from the command line until that is turned on in TerminalX.", `In TerminalX, open Settings and turn on "${CLOUD_CONTROL_SETTING}".`);
  }
}

/**
 * Confirm a request under the legacy confirm-only policy. Routine compute
 * and lifecycle operations under the shipped policy use the Settings grant.
 * Only under `"setting"` alone is nothing asked.
 *
 * The question is a native dialog (`cloud_control_confirm`): only its agree
 * button agrees (Refuse, a dismissal and no answer within 40 seconds all
 * decline), its default button refuses, one is shown at a time, the app's
 * computer use is paused while it is open, and after a refusal or an
 * unanswered question the app does not ask again for a while. That stops
 * mistakes and nagging. Computer use never operates this app's own windows
 * and this version's helper serves only the app (PRO-90). A hostile agent
 * with a shell can still press the button by other means: a helper from an
 * older version while it holds Accessibility (the app tries to remove that
 * grant at every launch and warns when it could not), the system's own
 * scripting,
 * or anything at all when TerminalX itself was granted Accessibility (see
 * skill-guides/terminalx-cli.md and docs/COMPUTER-USE.md, Security).
 */
async function confirmInWindow(what: string, okLabel: string): Promise<void> {
  if (policy === "setting") return;
  const answer = await cloudControlNative.confirm(what, okLabel).catch(() => "declined" as const);
  // Only "accepted" is agreement: a refusal, no answer in time, a question already on screen, and anything unexpected all decline.
  if (answer === "accepted") return;
  const { message, recovery } = refusalWords(answer);
  throw new CloudControlError("declined", message, recovery);
}

/** The Settings grant authorizes lifecycle operations and routine compute, including billed wake/create. */
async function authorizeRoutineCompute(what: string, okLabel: string): Promise<void> {
  assertAllowed();
  if (policy === "confirm") {
    await confirmInWindow(what, okLabel);
    return;
  }
  // Native dispatch precedes catalog/quote I/O; recheck the grant at admission.
  assertAllowed((await loadCloudControlSetting()) && allowed());
}
export const CLOUD_CONTROL_CAPABILITIES = ["projects.list", "sessions.list", "sessions.create", "send", "read", "wait", "stop", "resume"] as const;

/** A refusal the CLI prints as `code: message`, with what to do about it. */
export class CloudControlError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly recovery: string | null = null,
  ) {
    super(message);
    this.name = "CloudControlError";
  }
}

const invalid = (message: string) => new CloudControlError("invalid_arguments", message, "Run terminalx --help and correct the named argument.");
const notFound = (message: string, recovery: string | null = null) => new CloudControlError("not_found", message, recovery);
const forbidden = (message: string) => new CloudControlError("forbidden", message);

type Params = Record<string, unknown>;

function text(params: Params, key: string): string | null {
  const value = params[key];
  return typeof value === "string" && value.trim() ? value : null;
}

function required(params: Params, key: string): string {
  const value = text(params, key);
  if (!value) throw invalid(`Missing ${key}.`);
  return value;
}

function signedIn() {
  const { status } = getAccount();
  if (status.state !== "signed-in") throw new CloudControlError("account_signed_out", "Sign in to TerminalX to use cloud workspaces.", "Open TerminalX and sign in.");
  return status;
}

/** CLI lists and explicit lookup include every live organization: sidebar visibility is a desktop display preference. */
function organizations(named: string | null) {
  const status = signedIn();
  const live = new Set(liveCloudOrgIds(status));
  const orgs = cloudOrganizations(status).filter((org) => live.has(org.id));
  if (!named) return orgs;
  const wanted = orgs.filter((org) => org.id === named || org.name.toLowerCase() === named.toLowerCase());
  // Not a member, no cloud there, or not reachable from this desktop: all read the same.
  if (!wanted.length) throw notFound(`No cloud organization ${named}.`, "List them with terminalx cloud status.");
  return wanted;
}

function projectsOf(orgId: string): CloudProject[] {
  const catalog = getCloudCatalog();
  const prefs = getPrefs();
  return placeCloudProjects(catalog.orgs[orgId] ?? { orgId, workspaces: [], repositories: null }, catalog.createMemory, {
    pinned: getCloudPins()[orgId],
    added: prefs.cloudProjects[orgId],
    blank: prefs.cloudBlankProjects[orgId],
  }).projects;
}

function workspaceView(item: CloudWorkspaceListItem) {
  const { workspace } = item;
  return {
    key: cloudWorkspaceKey(workspace.orgId, workspace.id),
    id: workspace.id,
    name: workspace.name,
    state: workspace.state,
    // The words the sidebar shows for it.
    status: deriveCloudActivity(item).label,
    attention: resolveCloudAttention(item),
    branch: workspace.launch?.workBranch ?? null,
    accessMode: workspace.accessMode,
    role: workspace.you?.role ?? null,
    authority: workspace.authority ?? null,
  };
}

function status() {
  // Off: say so, and nothing about the account or its organizations.
  if (!allowed()) return { version: CLOUD_CONTROL_VERSION, policy, enabled: false, capabilities: [] as string[], organizations: [] as never[], enable: `In TerminalX, open Settings and turn on "${CLOUD_CONTROL_SETTING}".` };
  const account = signedIn();
  const live = new Set(liveCloudOrgIds(account));
  return {
    version: CLOUD_CONTROL_VERSION,
    // Which of the two answers this app ships, and whether cloud commands run at all.
    policy,
    enabled: true,
    capabilities: [...CLOUD_CONTROL_CAPABILITIES],
    organizations: cloudOrganizations(account).map((org) => ({ id: org.id, name: org.name, role: org.role, live: live.has(org.id), mayStartSessions: mayStartCloudSessions(account, org.id) === true })),
  };
}

function projectsList(params: Params) {
  const account = signedIn();
  const projects = organizations(text(params, "org")).flatMap((org) =>
    projectsOf(org.id).map((project) => ({
      key: project.key,
      orgId: org.id,
      orgName: org.name,
      name: project.fullName,
      repository: project.blank ? null : project.identity,
      accessible: project.selected,
      mayStartSessions: mayStartCloudSessions(account, org.id) === true && project.selected,
      workspaces: project.workspaces.map((node) => workspaceView(node.item)),
    })),
  );
  return { projects };
}

/** An organization's plain name, as a command's `org` takes it: the app's lists add an address to a name two share. */
function plainOrgName(session: CloudDashboardSession): string {
  const org = getAccount().status.organizations?.find((item) => item.id === session.orgId);
  return !org || org.isPersonal ? session.orgName : org.name;
}

function sessionView(session: CloudDashboardSession) {
  return {
    key: session.key,
    title: session.title,
    orgId: session.orgId,
    orgName: plainOrgName(session),
    projectKey: session.projectKey,
    projectName: session.projectName,
    workspaceKey: cloudWorkspaceKey(session.orgId, session.workspaceId),
    workspaceName: session.workspaceName,
    branch: session.branch ?? null,
    modified: session.modified,
    stopped: session.stopped,
    connected: session.connected,
    // False: only what this desktop saved earlier is known of it.
    fresh: session.fresh,
    rowStatus: session.rowStatus,
    detailedStatus: sessionStatus(session.rowStatus ?? session),
    tabs: session.tabs.map((tab) => ({ id: tab.tabId, agent: tab.harness, title: tab.title, status: tab.status })),
  };
}

async function sessionsList(params: Params) {
  const orgs = new Set(organizations(text(params, "org")).map((org) => org.id));
  const project = text(params, "project");
  if (project && !isCloudKey(project)) throw invalid("--project must be a cloud project key (cloud:<org>:<repository>), as terminalx projects list --cloud prints it.");
  // The same projection the Agent Dashboard and the palette read; it settles a microtask after it is first asked for.
  getCloudDashboard();
  await new Promise<void>((resolve) => queueMicrotask(resolve));
  const sessions = getCloudDashboard()
    .filter((session) => orgs.has(session.orgId) && (!project || session.projectKey === project))
    .map(sessionView);
  // Titles and tabs are end-to-end encrypted: a workspace this desktop never opened has none to show until it is opened in the app.
  const known = new Set(sessions.map((session) => session.workspaceKey));
  const notLoaded = [...orgs].flatMap((orgId) =>
    projectsOf(orgId)
      .filter((candidate) => !project || candidate.key === project)
      .flatMap((candidate) => candidate.workspaces.filter((node) => !known.has(node.key) && node.item.workspace.you?.role !== "none").map((node) => ({ key: node.key, name: node.item.workspace.name, projectKey: candidate.key }))),
  );
  return { sessions, workspacesNotLoaded: notLoaded };
}

interface Target {
  key: string;
  orgId: string;
  workspaceId: string;
  sessionId: string;
  workspaceKey: string;
  item: CloudWorkspaceListItem;
}

/** A session by its key. One of a workspace this person cannot see reads exactly like one that does not exist. */
function resolveSession(selector: string): Target {
  signedIn();
  const parsed = parseCloudWorkspaceKey(selector);
  if (!parsed?.sessionId) throw invalid("A cloud session is named by its key (cloud:<org>:<workspace>:<session>), as terminalx sessions list --cloud prints it.");
  if (!liveCloudOrgIds(getAccount().status).includes(parsed.orgId)) throw notFound(`No cloud session ${selector}.`);
  const item = findCloudWorkspace(getCloudCatalog(), parsed.orgId, parsed.workspaceId);
  if (!item) throw notFound(`No cloud session ${selector}.`, "List them with terminalx sessions list --cloud.");
  return { key: selector, orgId: parsed.orgId, workspaceId: parsed.workspaceId, sessionId: parsed.sessionId, workspaceKey: cloudWorkspaceKey(parsed.orgId, parsed.workspaceId), item };
}

function resolveWorkspace(selector: string): { orgId: string; workspaceId: string; key: string; item: CloudWorkspaceListItem } {
  signedIn();
  const parsed = parseCloudWorkspaceKey(selector);
  if (!parsed) throw invalid("A cloud workspace is named by its key (cloud:<org>:<workspace>), as terminalx projects list --cloud prints it.");
  const item = liveCloudOrgIds(getAccount().status).includes(parsed.orgId) ? findCloudWorkspace(getCloudCatalog(), parsed.orgId, parsed.workspaceId) : null;
  if (!item) throw notFound(`No cloud workspace ${selector}.`, "List them with terminalx projects list --cloud.");
  return { orgId: parsed.orgId, workspaceId: parsed.workspaceId, key: cloudWorkspaceKey(parsed.orgId, parsed.workspaceId), item };
}

/** Who this person is in the workspace: the runtime's word while connected, else the list's, else the last this desktop saw. */
function youIn(target: Target, state: WorkspaceConnectionState): WorkspaceYou | null {
  const collab = getCollab(target.workspaceKey);
  if (state.state === "connected") return effectiveYou(state, collab);
  return listedYou(target.item.workspace.you) ?? collab.lastYou;
}

/** The session's agent tabs this desktop knows, from its cache (a disk read, never a connection). */
async function tabsOf(target: Target): Promise<CloudAgentTab[]> {
  const scope = { organizationId: target.orgId, workspaceId: target.workspaceId };
  await loadCloudAgents(scope);
  return getCloudAgents(scope).tabs.filter((tab) => tab.info.sessionId === target.sessionId);
}

/** How long a lookup may take in all, catalog read and tab list included: well inside the 50 s the socket waits. */
export const LOOKUP_WITHIN_MS = 15_000;
/**
 * A send's lookup is shorter: a send to a workspace that is not running may
 * still ask the person (up to 40 s, the native question's limit), and their
 * answer has to reach the CLI inside the same 50 s.
 */
export const SEND_LOOKUP_WITHIN_MS = 8_000;
/** Tabs known only from checkpoint metadata that one lookup reads, as opening a session does. */
const LOOKUP_CHECKPOINTS = 20;

/** What `work` gives, or null once `deadline` (ms) has passed: what is still on its way is not waited for. */
async function by<T>(deadline: number, work: Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), Math.max(0, deadline - Date.now()));
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Learn the session's tabs as opening it in the app does, for one this
 * desktop has no tab of yet: the first session of a workspace the CLI just
 * created, or one started elsewhere (PRO-109). A running workspace's runtime
 * is asked for its tab list over a `connect` lease, which attaches and never
 * resumes. Otherwise the workspace's checkpoints are listed again and each
 * tab known only from one reads it to learn its session: reads of the API,
 * never a wake. Nothing is asked of a workspace this person has no role in,
 * by the list's word first and then the runtime's. All of it within
 * `withinMs`. Says what was found out, for the answer when the tab is still
 * not known.
 */
async function lookUpTabs(target: Target, withinMs: number): Promise<"listed" | "unreachable" | "starting" | "stopped"> {
  const deadline = Date.now() + withinMs;
  const scope = { organizationId: target.orgId, workspaceId: target.workspaceId };
  const held = connectedCloudClient(target.workspaceKey);
  assertReadable(youIn(target, held ? held.connection : { state: "idle" }));
  if (!machineRunning(target.item)) {
    // The list held here can be behind a workspace that has just started: ask it again.
    await by(deadline, refreshCloudCatalog(target.orgId).catch(() => undefined));
    const item = findCloudWorkspace(getCloudCatalog(), target.orgId, target.workspaceId);
    if (!item) throw notFound(`No cloud session ${target.key}.`, "List them with terminalx sessions list --cloud.");
    // What follows (a send's wake rules, a wait's live follow) goes by the list of now.
    target.item = item;
    assertReadable(youIn(target, held ? held.connection : { state: "idle" }));
  }
  if (machineRunning(target.item)) {
    const leasing = retainCloudConnection({ orgId: target.orgId, workspaceId: target.workspaceId }, "connect").catch(() => null);
    const lease = await by(deadline, leasing);
    // A lease that comes after the deadline is given straight back.
    if (!lease) void leasing.then((late) => late?.release());
    if (lease) {
      try {
        const client = await waitCloudConnected(lease, Math.max(0, deadline - Date.now()), { stoppedIsError: true });
        // The runtime's own word on access decides before anything of the workspace is read.
        assertReadable(youIn(target, client.connection));
        if (await by(deadline, syncLiveTabs(scope, client).then(() => true))) return "listed";
      } catch (error) {
        if (error instanceof CloudControlError) throw error;
      } finally {
        lease.release();
      }
    }
  }
  await by(deadline, relistCloudCheckpoints(scope).catch(() => undefined));
  const placeholders = getCloudAgents(scope).tabs.filter((tab) => tab.placeholder).slice(0, LOOKUP_CHECKPOINTS);
  await by(deadline, Promise.all(placeholders.map((tab) => refreshFromCheckpoint(scope, tab.tabId).catch(() => false))));
  if (machineRunning(target.item)) return "unreachable";
  return target.item.workspace.state === "provisioning" || resuming(target.item) ? "starting" : "stopped";
}

const STARTING_RECOVERY = "Run the command again in a moment: terminalx projects list --cloud shows how far the workspace has got.";

/**
 * The session the workspace's launch names is listed (`sessions list`)
 * before its agent has a tab. Until the launch has settled, that session is
 * starting, not missing; once it failed, the answer says why. Null for any
 * other session, or a launch that is running.
 */
function launchRefusal(target: Target, wanted: string | null): CloudControlError | null {
  const { item } = target;
  const launch = item.workspace.launch;
  if (!launch || launch.sessionId !== target.sessionId || (wanted && launch.tabId !== wanted)) return null;
  const phase = phaseOf(item);
  if (phase === "failed") return notFound(`Session ${target.key} has no agent tab: its first prompt did not start one. ${failureMessage(item)}`);
  if (settled(phase)) return null;
  if (runtimeNotPickedUp(item, Date.now()) !== null) return notFound(`Session ${target.key} has no agent tab yet. ${RUNTIME_NOT_PICKED_UP}`);
  const label = PHASES.find((known) => known.id === phase)?.label ?? phase;
  return new CloudControlError("cloud_workspace_starting", `Session ${target.key} has no agent tab yet: its workspace is still starting it (${label.toLowerCase()}).`, STARTING_RECOVERY);
}

async function resolveTab(target: Target, wanted: string | null, withinMs = LOOKUP_WITHIN_MS): Promise<CloudAgentTab> {
  let tabs = await tabsOf(target);
  const found = () => (wanted ? tabs.some((candidate) => candidate.tabId === wanted) : tabs.length > 0);
  let lookedUp: Awaited<ReturnType<typeof lookUpTabs>> | null = null;
  if (!found()) {
    lookedUp = await lookUpTabs(target, withinMs);
    tabs = await tabsOf(target);
  }
  if (!found()) {
    const starting = launchRefusal(target, wanted);
    if (starting) throw starting;
  }
  if (wanted) {
    const tab = tabs.find((candidate) => candidate.tabId === wanted);
    if (!tab) throw notFound(`Session ${target.key} has no tab ${wanted}.`, "List its tabs with terminalx sessions list --cloud --json.");
    return tab;
  }
  if (!tabs.length) {
    if (lookedUp === "listed") throw notFound(`No cloud session ${target.key} with an agent tab is in its workspace.`, "List them with terminalx sessions list --cloud.");
    if (lookedUp === "unreachable") throw new CloudControlError("cloud_workspace_unreachable", `Nothing of session ${target.key} is on this desktop yet, and its workspace did not answer in time.`, "Run the command again in a moment.");
    if (lookedUp === "starting") throw new CloudControlError("cloud_workspace_starting", `Session ${target.key} has no agent tab yet: its workspace is still starting.`, STARTING_RECOVERY);
    throw notFound(`Nothing of session ${target.key} is on this desktop yet, and its workspace is not running: no saved checkpoint names it.`, "Run the command again once the workspace is running (terminalx cloud resume resumes a stopped one).");
  }
  // The tab worked in last.
  return [...tabs].sort((a, b) => b.info.modified.localeCompare(a.info.modified))[0];
}

/** Reading needs a role, as in the app: someone the workspace is not shared with is shown nothing of it. */
function assertReadable(you: WorkspaceYou | null) {
  if (you?.role === "none" && you.listed !== false) throw forbidden(NOT_SHARED_REASON);
}

/** `send --idempotency-key`: the answer a key already got, for this run of the app. A retry gets it instead of sending again. */
const sent = new Map<string, Promise<unknown>>();
const SENT_KEYS = 500;

/**
 * What a command from a session that works for a bot is held to (PRO-514).
 * The app's native side works it out from the bot's access as it is now
 * (`bots::cloud`, the rule its local sessions are held by) and writes it into
 * the command; one a caller wrote is dropped there. Nothing here decides how
 * wide a mode is: `modes` says what each mode is held to, and `limit` is what
 * a mode it does not list is held to.
 */
interface BotHoldRule {
  limit: string;
  why: string;
  modes: Record<string, string>;
}

interface BotHold {
  /** Absent for a bot with full access: nothing is narrowed. */
  mode: { terminal: BotHoldRule; nativeCodex: BotHoldRule } | null;
  /** `send`: the target is the bot's only if it is its workspace's first session. */
  launchOnly: boolean;
  /** `resume`: the workspace's sessions that work for the bot, by key, and whether its first session does. */
  sessions: string[];
  launch: boolean;
  /**
   * The organisation the bot's conversation works in (PRO-483): `"personal"` for the account's personal
   * organisation, an organisation's id, or `""` for none. Cloud time is billed to the organisation the work is
   * for, so only that organisation's workspaces are taken. Null from a build that sent none.
   */
  org: string | null;
}

const BOT_HOLD_UNREADABLE = "This command comes from a session that works for a bot, and what it is held to could not be read, so it was not run.";

function botHoldRule(value: unknown): BotHoldRule {
  const rule = value as Partial<BotHoldRule> | null;
  if (!rule || typeof rule !== "object" || typeof rule.limit !== "string" || !rule.limit || !rule.modes || typeof rule.modes !== "object" || Object.values(rule.modes).some((mode) => typeof mode !== "string" || !mode)) {
    throw forbidden(BOT_HOLD_UNREADABLE);
  }
  return { limit: rule.limit, why: typeof rule.why === "string" ? rule.why : "", modes: rule.modes };
}

/** The hold a command carries, or null for one that carries none. One that cannot be read refuses the command. */
function botHoldOf(params: Params): BotHold | null {
  const hold = params.botHold;
  if (hold === undefined || hold === null) return null;
  if (typeof hold !== "object" || Array.isArray(hold)) throw forbidden(BOT_HOLD_UNREADABLE);
  const { mode, launchOnly, sessions, launch, org } = hold as Record<string, unknown>;
  if (sessions !== undefined && (!Array.isArray(sessions) || sessions.some((key) => typeof key !== "string"))) throw forbidden(BOT_HOLD_UNREADABLE);
  if (org !== undefined && org !== null && typeof org !== "string") throw forbidden(BOT_HOLD_UNREADABLE);
  return {
    mode: mode === undefined || mode === null ? null : { terminal: botHoldRule((mode as Record<string, unknown>).terminal), nativeCodex: botHoldRule((mode as Record<string, unknown>).nativeCodex) },
    launchOnly: launchOnly === true,
    sessions: (sessions as string[] | undefined) ?? [],
    launch: launch === true,
    org: typeof org === "string" ? org : null,
  };
}

/**
 * Refuse a bot's command on a workspace of an organisation its conversation does not work in (PRO-483): the
 * work, and the cloud time it is billed for, belong to the organisation the conversation was started in.
 */
export function assertBotOrg(hold: BotHold | null, orgId: string): void {
  if (!hold || hold.org === null) return;
  const org = cloudOrganizations(getAccount().status).find((candidate) => candidate.id === orgId);
  const allowed = hold.org === "personal" ? org?.isPersonal === true : hold.org !== "" && hold.org === orgId;
  if (allowed) return;
  const here = hold.org === "" ? "a place its bot no longer works in" : hold.org === "personal" ? "your personal work" : "another organisation";
  throw forbidden(`This conversation of a bot works for ${here}, so it does not use ${org?.name ?? "this organisation"}'s cloud workspaces: cloud time is billed to the organisation the work is for.`);
}

/** The mode a bot's hold lets this tab run in: the one it would run in next, or the limit when that is wider. */
function heldMode(mode: NonNullable<BotHold["mode"]>, tab: CloudAgentTab): string {
  const rule = tab.info.transport === "experimentalCodexStdio" ? mode.nativeCodex : mode.terminal;
  const next = tab.pendingConfig?.mode ?? tab.info.requestedPermissionMode ?? tab.info.permissionMode;
  return Object.hasOwn(rule.modes, next) ? rule.modes[next]! : rule.limit;
}

/**
 * The last message `send` put in for each tab (by workspace key and tab), and
 * how far this desktop knew the tab before it: a status `wait` reads that was
 * reported up to that seq is from before the message (#668).
 */
const lastSends = new Map<string, { commandId: string; seq: number }>();
const sendKey = (workspaceKey: string, tabId: string) => `${workspaceKey}\0${tabId}`;

function send(params: Params): Promise<unknown> {
  const key = text(params, "idempotencyKey");
  if (!key) return sendOnce(params);
  const scoped = `${text(params, "target") ?? ""}\0${key}`;
  const earlier = sent.get(scoped);
  if (earlier) return earlier;
  const attempt = sendOnce(params);
  sent.set(scoped, attempt);
  if (sent.size > SENT_KEYS) sent.delete(sent.keys().next().value!);
  // A send that was refused may be asked for again with the same key.
  attempt.catch(() => sent.get(scoped) === attempt && sent.delete(scoped));
  return attempt;
}

/**
 * Whether a message to this workspace may start it. The server resumes a
 * stopped workspace for any message, so this must not go by what the list
 * said a while ago:
 *
 * - connected to it: it is running;
 * - otherwise the list is read again now. Stopped, on its way down (a stop
 *   still running), or a list that could not be read: it may be stopped.
 */
async function mayBeStopped(target: Target, state: WorkspaceConnectionState): Promise<boolean> {
  if (state.state === "connected") return false;
  const asked = Date.now();
  await refreshCloudCatalog(target.orgId).catch(() => undefined);
  const catalog = getCloudCatalog();
  const org = catalog.orgs[target.orgId];
  const fresh = !!org && org.source === "live" && org.error === null && (org.fetchedAt ?? 0) >= asked;
  const item = findCloudWorkspace(catalog, target.orgId, target.workspaceId);
  if (!item) throw notFound(`No cloud session ${target.key}.`, "List them with terminalx sessions list --cloud.");
  if (!fresh) return true;
  return cloudAsleep(state, item.workspace.state) || stopping(item) || item.workspace.state !== "ready";
}

/** The server refused a `wake: false` message: the workspace is not running, and nothing was stored. */
const workspaceStopped = (error: unknown) => (error instanceof Error ? error.message : String(error)) === WORKSPACE_STOPPED;

async function sendOnce(params: Params) {
  const target = resolveSession(required(params, "target"));
  const message = required(params, "text");
  assertBotOrg(botHoldOf(params), target.orgId);
  const tab = await resolveTab(target, text(params, "tab"), SEND_LOOKUP_WITHIN_MS);
  const scope = { organizationId: target.orgId, workspaceId: target.workspaceId };
  const client = connectedCloudClient(target.workspaceKey);
  const state: WorkspaceConnectionState = client ? client.connection : { state: "idle" };
  const you = youIn(target, state);
  const info = cloudConnectionInfo(target.workspaceKey);
  // The composer's backend: the same refusals, the mailbox, and one wake of a stopped workspace.
  const backend = cloudSessionBackend({
    key: target.key,
    workspaceKey: target.workspaceKey,
    scope,
    sessionId: target.sessionId,
    state,
    client,
    workspaceState: target.item.workspace.state,
    authority: (state.state === "connected" ? state.authority : null) ?? info.authority ?? target.item.workspace.authority ?? null,
    outbox: getCloudAgents(scope).outbox,
    followUps: () => [],
    wake: async () => {
      const lease = await wakeCloudConnection({ orgId: target.orgId, workspaceId: target.workspaceId });
      lease.release();
    },
    you,
  });
  if (backend.readOnlyReason) throw forbidden(backend.readOnlyReason);
  // The composer is closed while someone else drives the tab. As there, a lease is the live runtime's word only.
  const collab = getCollab(target.workspaceKey);
  const lease = client && collab.available && you ? (collab.leases[tab.tabId] ?? null) : null;
  const gate = tabGate(you, lease, Date.now(), tab.info.status === "in_progress" || tab.info.status === "waiting", personName);
  if (gate.blocked) throw forbidden(gate.blocked);
  // A bot's session prompts a session that works for the same bot, held to the bot's access as it is now (PRO-514).
  const hold = botHoldOf(params);
  if (hold?.launchOnly && target.item.workspace.launch?.sessionId !== target.sessionId) {
    throw forbidden("A session that works for a bot does not prompt a cloud session that does not work for the same bot.");
  }
  if (hold?.mode) {
    const rule = tab.info.transport === "experimentalCodexStdio" ? hold.mode.nativeCodex : hold.mode.terminal;
    // The runtime takes a mode only from a manager or an approver: from anyone else the prompt would arrive and the mode would not.
    if (!mayConfigure(you)) throw forbidden(`This cloud session cannot be held to its bot's access from here (${rule.why}): you may not set its permission mode in this workspace, so the message was not sent.`);
    const held = getCloudAgents(scope).tabs.find((candidate) => candidate.tabId === tab.tabId);
    if (!held || !holdCloudAgentTabMode(scope, tab.tabId, heldMode(hold.mode, held))) {
      throw forbidden(`This cloud session cannot be held to its bot's access from here (${rule.why}): this desktop holds no tab of it to set the mode on, so the message was not sent.`);
    }
  }
  // Set by the runtime the command came in at, which knows its caller.
  const fromAgent = params.fromAgent === true;
  const before = new Set(getCloudAgents(scope).outbox.map((entry) => entry.clientCommandId));
  const known = getCloudAgents(scope).tabs.find((candidate) => candidate.tabId === tab.tabId) ?? tab;
  const knew = Math.max(known.info.lastSeq, lastSeq(target.sessionId, tab.tabId));
  // The message resumes a stopped workspace, which starts billing its compute.
  const confirmResume = () => authorizeRoutineCompute(`send a message to the stopped cloud VM ${target.item.workspace.name}. Sending wakes it, which starts billing its compute.`, "Wake and send");
  if (getAccount().status.agentCommandWake === true) {
    // The server decides (PRO-89): posted so that it starts nothing, a workspace that is not running refuses it
    // and keeps nothing. No list read a moment ago can be stale. Then the Settings grant authorizes the wake.
    try {
      await backend.send(tab.tabId, message, [], { wake: false, fromAgent });
    } catch (error) {
      if (!workspaceStopped(error)) throw error;
      void refreshCloudCatalog(target.orgId).catch(() => undefined);
      await confirmResume();
      // The same message again: native code posts the envelope that was refused, under its one command id.
      await backend.send(tab.tabId, message, [], { fromAgent });
    }
  } else {
    // A server that does not know the option: go by the list, read again now.
    if (await mayBeStopped(target, state)) await confirmResume();
    await backend.send(tab.tabId, message, [], { fromAgent });
  }
  const entry = getCloudAgents(scope).outbox.find((candidate) => !before.has(candidate.clientCommandId) && candidate.tabId === tab.tabId);
  if (entry) {
    const key = sendKey(target.workspaceKey, tab.tabId);
    lastSends.delete(key);
    lastSends.set(key, { commandId: entry.clientCommandId, seq: knew });
    if (lastSends.size > SENT_KEYS) lastSends.delete(lastSends.keys().next().value!);
  }
  return {
    session: target.key,
    tabId: tab.tabId,
    commandId: entry?.clientCommandId ?? null,
    // queued: the workspace takes it when its runtime is up (a stopped one is resumed for it).
    state: entry?.state ?? "queued",
    wake: entry?.wake ?? null,
  };
}

async function read(params: Params) {
  const target = resolveSession(required(params, "target"));
  const client = connectedCloudClient(target.workspaceKey);
  assertReadable(youIn(target, client ? client.connection : { state: "idle" }));
  const tab = await resolveTab(target, text(params, "tab"));
  const scope = { organizationId: target.orgId, workspaceId: target.workspaceId };
  // The encrypted checkpoint, when it is newer than what is kept here: a read of the API, never a wake.
  await refreshFromCheckpoint(scope, tab.tabId).catch(() => undefined);
  let events = getTabLog(target.sessionId, tab.tabId).events.filter((event) => event.payload.type !== "delta");
  const since = typeof params.since === "number" ? params.since : null;
  const tail = typeof params.tail === "number" ? params.tail : null;
  if (since !== null) events = events.filter((event) => event.seq > since);
  if (tail !== null) events = events.slice(Math.max(0, events.length - tail));
  const current = getCloudAgents(scope).tabs.find((candidate) => candidate.tabId === tab.tabId) ?? tab;
  return { session: target.key, tabId: tab.tabId, status: current.info.status, source: current.source, events };
}

/** While connected the runtime's own events say when the tab settles; this only re-reads them. */
const WAIT_LIVE_MS = 1_000;
/** Not connected (a stopped workspace): the saved checkpoint is asked for, at a gentle pace. */
const WAIT_CHECKPOINT_MS = 5_000;
/**
 * One call waits at most this long. The CLI asks again until its own timeout,
 * so a caller that goes away (Ctrl-C, a killed agent) leaves at most one
 * short wait, and its connection lease, behind in the window.
 */
export const WAIT_CHUNK_SECONDS = 30;

/**
 * Why a wait ends: someone can answer the agent, it stopped on an error, it
 * asks in its own terminal, its turn ended, or nothing runs.
 */
export type WaitSettled = { reason: "permission" } | { reason: "recovery"; recovery: RecoveryKind } | { reason: "terminal" } | { reason: "stop" } | { reason: "stopped" };

/** The newest committed event of a transcript, as `lastSeq` finds its seq. */
function lastCommitted(events: AgentEvent[]): AgentEvent | undefined {
  for (let i = events.length - 1; i >= 0; i--) if (events[i].payload.type !== "delta") return events[i];
  return undefined;
}

/** A prompt typed in, an error taken back, or a request decided: the turn has moved on from any wait before it. */
function movesOn(event: AgentEvent | undefined): boolean {
  const p = event?.payload;
  return (p?.type === "user_message" && !p.queued) || (p?.type === "recovery" && !p.kind) || p?.type === "permission_decided";
}

/**
 * Why a wait ends now (#668), or null while the tab works or a message to it
 * is on its way.
 *
 * - "permission" only for what someone can answer: a request the runtime
 *   holds. It holds an agent's questions as it holds its permission requests.
 * - A waiting tab is judged only on a transcript that has reached its status:
 *   one behind may tell of an earlier stop. An error the agent stopped on is
 *   "recovery", with its kind (the window's "Needs attention"); no error and
 *   nothing to answer is a prompt only the agent's own terminal shows.
 * - A status the transcript has moved past (a tab that streams here hears of
 *   an event before the status that follows it) ends nothing.
 * - A chat that was cut off and goes on by itself (`soon`) needs nobody until
 *   its time has run out, by the rule of the rows (`goesOn.ts`).
 * - A turn that failed is no turn that ended, also where the failure left no
 *   warning. One a person stopped is.
 */
export function settledReason(info: Pick<AgentTabInfo, "status" | "pendingPermissions" | "followUps" | "lastSeq">, events: AgentEvent[], onItsWay: boolean, soon?: { goesOnAt: number | null | undefined; now: number }): WaitSettled | null {
  if (info.pendingPermissions.length > 0) return { reason: "permission" };
  // A message still on its way is work to wait for: what the tab says now is from before it.
  if (onItsWay) return null;
  if (soon && goesOnByItself({ status: info.status, goesOnAt: soon.goesOnAt }, soon.now)) return null;
  const last = lastCommitted(events);
  const seen = last?.seq ?? 0;
  if (info.status === "waiting") {
    if (seen < info.lastSeq) return null;
    const recovery = recoveryFromEvents(events);
    if (recovery) return { reason: "recovery", recovery };
    return seen === info.lastSeq && !movesOn(last) ? { reason: "terminal" } : null;
  }
  // A follow-up the runtime holds starts as soon as the turn ends, and a prompt after the status starts a turn of its own.
  if (info.followUps.length > 0 || (last?.payload.type === "user_message" && !last.payload.queued)) return null;
  if ((info.status === "completed" || info.status === "idle") && seen >= info.lastSeq && lastEnd(events)?.status === "error") return { reason: "recovery", recovery: recoveryFromEvents(events) ?? "failed" };
  if (info.status === "completed") return { reason: "stop" };
  if (info.status === "idle") return { reason: "stopped" };
  return null;
}

/**
 * How long a wait that has settled is held before it is told: a chat that lost
 * its connection may go on by itself, which is known only a moment later, and
 * a reply may come after the tab's status.
 */
export function settledFor(settled: WaitSettled, reply: "behind" | object): number {
  return Math.max(settled.reason === "recovery" && settled.recovery === "disconnected" ? GOES_ON_KNOWN_MS : 0, reply === "behind" ? REPLY_WAIT_MS : 0);
}

/** The end of the agent's last turn. */
function lastEnd(events: AgentEvent[]) {
  for (let at = events.length - 1; at >= 0; at--) {
    const { payload, subagent } = events[at];
    if (!subagent && payload.type === "turn_completed") return payload;
  }
  return null;
}

/** What was said in the turn that ends at `own[end]`, its final text or else its last message, and whether the agent started it itself. */
function turnEndingAt(own: AgentEvent[], end: number): { said: string | null; selfStarted: boolean } {
  const ended = own[end].payload;
  let said = ended.type === "turn_completed" && ended.finalText?.trim() ? ended.finalText : null;
  for (let at = end - 1; at >= 0; at--) {
    const payload = own[at].payload;
    if (payload.type === "turn_completed") break;
    if (payload.type === "turn_started") return { said, selfStarted: !!payload.startedBy };
    if (said === null && payload.type === "assistant_text" && payload.text.trim()) said = payload.text;
  }
  return { said, selfStarted: false };
}

const REPLY_CHARS = 12_000;
/** How long a wait that ended stays for a transcript that is behind the tab's status. */
export const REPLY_WAIT_MS = 5_000;

/**
 * What the agent said when its turn ended, for a wait that asked for it
 * (`withReply`), as native code adds it for a session on this computer
 * (`worker_report::last_reply`): the last turn somebody prompted, not one the
 * agent started itself to note that a background task finished.
 *
 * Of a turn that failed, the words of the agent or its service for why, where
 * they are known: the sentence the chat shows for it is ours.
 *
 * "behind" while the transcript has not reached the tab's status: its last
 * reply would be the one to an earlier message.
 */
export function endedReply(params: Params, settled: WaitSettled, info: Pick<AgentTabInfo, "lastSeq">, events: AgentEvent[]): { reply?: string; replyShortened?: true } | "behind" {
  if (params.withReply === true && settled.reason === "recovery") {
    const end = lastEnd(events);
    return end?.status === "error" && end.detail ? { reply: end.detail } : {};
  }
  if (params.withReply !== true || (settled.reason !== "stop" && settled.reason !== "stopped")) return {};
  if ((lastCommitted(events)?.seq ?? 0) < info.lastSeq) return "behind";
  const own = events.filter((event) => !event.subagent);
  let last: string | null | undefined;
  let reply: string | null | undefined;
  for (let end = own.length - 1; end >= 0 && reply === undefined; end--) {
    if (own[end].payload.type !== "turn_completed") continue;
    const turn = turnEndingAt(own, end);
    if (last === undefined) last = turn.said;
    if (!turn.selfStarted) reply = turn.said;
  }
  // Nothing but turns the agent started itself: the last of them is all there is.
  if (reply === undefined) reply = last;
  if (!reply) return {};
  const letters = [...reply];
  return letters.length > REPLY_CHARS ? { reply: letters.slice(0, REPLY_CHARS).join(""), replyShortened: true } : { reply };
}

const OUTBOX_PENDING = new Set(["unsent", "queued", "leased"]);

/**
 * Whether a message to the tab has not reached its agent yet, as this desktop
 * sees it: still in the mailbox, or typed by the runtime after the status held
 * here was reported. One the runtime holds as a follow-up is not: it goes when
 * the turn allows, and the tab's own state says why it waits.
 */
function messageOnItsWay(tab: CloudAgentTab, outbox: OutboxEntry[], sent: { commandId: string; seq: number } | undefined): boolean {
  if (outbox.some((entry) => entry.tabId === tab.tabId && OUTBOX_PENDING.has(entry.state))) return true;
  if (!sent) return false;
  const typed = outbox.some((entry) => entry.clientCommandId === sent.commandId && entry.state === "applied")
    && !tab.info.followUps.some((followUp) => followUp.clientCommandId === sent.commandId);
  return typed && tab.info.lastSeq <= sent.seq;
}

/** Until the tab needs someone or its turn ends. It follows the runtime while it runs and never wakes a stopped one. */
async function wait(params: Params, sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), now: () => number = Date.now) {
  const target = resolveSession(required(params, "target"));
  const first = connectedCloudClient(target.workspaceKey);
  assertReadable(youIn(target, first ? first.connection : { state: "idle" }));
  const seconds = typeof params.timeoutSeconds === "number" ? Math.min(Math.max(params.timeoutSeconds, 0), WAIT_CHUNK_SECONDS) : WAIT_CHUNK_SECONDS;
  // Counted from here: looking up a tab this desktop did not know yet comes out of the same chunk.
  const deadline = now() + seconds * 1000;
  const tab = await resolveTab(target, text(params, "tab"));
  const scope = { organizationId: target.orgId, workspaceId: target.workspaceId };
  // A running workspace is followed live; `connect` attaches and never resumes.
  let lease: CloudLease | null = null;
  let endedAt: number | null = null;
  if (target.item.workspace.state === "ready") lease = await retainCloudConnection({ orgId: target.orgId, workspaceId: target.workspaceId }, "connect").catch(() => null);
  try {
    for (;;) {
      const live = !!connectedCloudClient(target.workspaceKey);
      const known = getCloudAgents(scope).tabs.find((candidate) => candidate.tabId === tab.tabId) ?? tab;
      // Connected, the runtime feeds the tab's status, and its transcript only while it streams here. The checkpoint is
      // read when not connected, or for a waiting tab whose transcript is behind its status: why it waits is told there.
      // So is, for a caller that asked for it, what the agent said when its turn ended.
      const ended = params.withReply === true && (known.info.status === "completed" || known.info.status === "idle");
      const behind = !known.live && (known.info.status === "waiting" || ended) && known.info.lastSeq > lastSeq(target.sessionId, tab.tabId);
      const checkpoint = !live || behind;
      if (checkpoint) await refreshFromCheckpoint(scope, tab.tabId).catch(() => undefined);
      const snapshot = getCloudAgents(scope);
      const current = snapshot.tabs.find((candidate) => candidate.tabId === tab.tabId) ?? tab;
      const onItsWay = messageOnItsWay(current, snapshot.outbox, lastSends.get(sendKey(target.workspaceKey, tab.tabId)));
      const { events } = getTabLog(target.sessionId, tab.tabId);
      const settled = settledReason(current.info, events, onItsWay, { goesOnAt: liveGoesOnAt(target.orgId, target.workspaceId, tab.tabId), now: now() });
      if (settled) {
        const reply = endedReply(params, settled, current.info, events);
        endedAt ??= now();
        if (now() >= Math.min(deadline, endedAt + settledFor(settled, reply))) return { session: target.key, tabId: tab.tabId, ...settled, status: current.info.status, ...(reply === "behind" ? {} : reply) };
      } else endedAt = null;
      if (now() >= deadline) return { session: target.key, tabId: tab.tabId, reason: "timeout", status: current.info.status };
      await sleep(Math.min(checkpoint ? WAIT_CHECKPOINT_MS : WAIT_LIVE_MS, Math.max(0, deadline - now())));
    }
  } finally {
    lease?.release();
  }
}

function resolveProject(selector: string): CloudProject {
  signedIn();
  if (!isCloudKey(selector)) throw invalid("--project must be a cloud project key (cloud:<org>:<repository>), as terminalx projects list --cloud prints it.");
  for (const orgId of liveCloudOrgIds(getAccount().status)) {
    const project = projectsOf(orgId).find((candidate) => candidate.key === selector);
    if (project) return project;
  }
  throw notFound(`No cloud project ${selector}.`, "List them with terminalx projects list --cloud.");
}

/** The issue a CLI start names, as the native side read it (`cloud_issue_start`); null for a session without one. */
function issueOf(params: Params): RuntimeIssueRef | null {
  const issue = params.issue;
  if (!issue || typeof issue !== "object") return null;
  const { provider, id, identifier, title, url } = issue as Record<string, unknown>;
  if ((provider !== "github" && provider !== "linear" && provider !== "jira") || typeof id !== "string" || typeof identifier !== "string" || typeof title !== "string" || typeof url !== "string") {
    throw invalid("The issue could not be read.");
  }
  return { provider, id, identifier, title, url };
}

async function sessionsCreate(params: Params) {
  const project = resolveProject(required(params, "project"));
  assertBotOrg(botHoldOf(params), project.orgId);
  const prompt = required(params, "prompt");
  const issue = issueOf(params);
  // The same rule as the project's "+": creating, resuming and adding a session are an owner's or admin's.
  if (mayStartCloudSessions(getAccount().status, project.orgId) !== true) throw forbidden(NEW_SESSION_ADMIN_REASON);
  if (!project.selected) throw forbidden("This repository is no longer selected for cloud workspaces in its organization.");
  const prefs = getPrefs();
  const defaults = launchDefaults(prefs);
  // Cloud workspaces run Claude Code, Codex, or Antigravity; ignore local-only default agents.
  const cloudDefaultAgent = defaults.harness === "codex" || defaults.harness === "antigravity" ? defaults.harness : "claude";
  const agent = text(params, "agent") ?? cloudDefaultAgent;
  const agentDefaults = defaultLaunchForAgent(agent, prefs);
  const explicitMode = typeof params.mode === "string";
  const mode = pickerMode(explicitMode ? (text(params, "mode") ?? "") : prefs.lastMode)?.id;
  if (explicitMode && !mode) throw invalid(`Unknown permission mode ${params.mode}.`);
  const request: CloudSessionRequest = {
    agent,
    model: text(params, "model") ?? agentDefaults.model,
    effort: text(params, "effort") ?? agentDefaults.effort,
    mode: mode ?? FIRST_RUN_PERMISSION_MODE,
    prompt,
    useWorktree: params.useWorktree !== false,
  };
  if (issue) {
    const settings = cloudPipelineSettings(project.key, prefs);
    const pipeline = params.noPipeline !== true && settings.enabled;
    request.title = `${issue.identifier} ${issue.title}`.slice(0, 80);
    request.issue = { ref: issue, body: text(params, "issueBody"), worktreeName: issueWorktreeName(issue.identifier, issue.title), pipeline, settings };
    // As the issue page starts one: the switches at the project's defaults for
    // an issue, said outright so an older runtime does not take its own (#700).
    if (pipeline) request.pipeline = {
      ...pipelineLaunchDefaults(settings, true),
      ...(typeof params.resolveConflicts === "boolean" ? { resolveConflicts: params.resolveConflicts } : {}),
      autoMerge: false,
    };
  }
  let outcome: CloudIssueOutcome | null = null;
  const plan = planCloudStart(project);
  if (issue && project.workspaces.length === 1) {
    const item = project.workspaces[0].item;
    const { workspace } = item;
    const manages = workspace.you ? workspace.you.role === "manager" : workspace.authority !== "participate";
    const attention = manages ? resolveCloudAttention(item, { agentRan: cloudAgentRan(item) }) : null;
    if (attention) throw new CloudControlError("cloud_workspace_needs_attention", attention.message, attention.recovery.instructions);
  }
  if (plan.kind === "reuse" || plan.kind === "wake") {
    const { workspace } = plan.node.item;
    // Waiting on a machine that is already starting costs nothing more; resuming a stopped one is said out loud.
    // One that is on its way down counts as stopped: connecting to it now would bring it back up.
    const down = workspace.state === "suspended" || stopping(plan.node.item);
    if (plan.kind === "wake" && down && params.wake !== true) {
      throw new CloudControlError("cloud_workspace_stopped", `The project's workspace ${workspace.name} is stopped. A new session there resumes it, which starts billing its compute.`, "Pass --wake to resume it for this session, or resume it first with terminalx cloud resume.");
    }
    const resumes = plan.kind === "wake" && down;
    if (resumes) await authorizeRoutineCompute(`start a session in the stopped cloud VM ${workspace.name}. That wakes it, which starts billing its compute.`, "Wake and start");
    let woke = resumes;
    let key: string;
    try {
      // The CLI does not move the window's selection. The list can say running while the runtime has
      // stopped by itself: that too is only woken when the caller said --wake (and, under "confirm", the person agrees).
      key = await startInWorkspace(plan, request, {
        select: false,
        onIssue: (said) => {
          outcome = said;
        },
        wakeIfStopped: async () => {
          if (params.wake !== true) return false;
          await authorizeRoutineCompute(`start a session in the cloud VM ${workspace.name}, which has stopped. That wakes it, which starts billing its compute.`, "Wake and start");
          woke = true;
          return true;
        },
      });
    } catch (error) {
      if (error instanceof Error && error.message === "cloud_workspace_stopped") {
        throw new CloudControlError("cloud_workspace_stopped", `The project's workspace ${workspace.name} has stopped. A new session there resumes it, which starts billing its compute.`, "Pass --wake to resume it for this session, or resume it first with terminalx cloud resume.");
      }
      throw error;
    }
    const issueOutcome = outcome as CloudIssueOutcome | null;
    if (!issueOutcome) return { created: "session", session: key, workspace: plan.node.key, resumed: woke };
    // What the issue page would show beside it: the pipeline, or why there is none.
    const pipelineNote = !issueOutcome.supported ? "The workspace runs an older TerminalX, which does not carry issues on to a pull request." : issueOutcome.note;
    return { created: "session", session: key, workspace: plan.node.key, resumed: woke, pipeline: issueOutcome.pipeline, pipelineNote };
  }
  // An issue starts in one of the project's workspaces, where its pipeline runs; a new machine starts with a plain prompt.
  if (issue) {
    throw new CloudControlError("cloud_workspace_required", `${project.fullName} has no workspace to start ${issue.identifier} in.`, "Start a workspace for the project first (terminalx sessions create with --confirm-spend), then start the issue in it.");
  }
  // No usable workspace: a new machine, which is always an explicit, priced step.
  const prepared = await prepareCloudCreate(project, request);
  const quote = { provider: prepared.providerLabel, currency: prepared.quote.currency, activeHourlyMicros: prepared.quote.activeHourlyMicros };
  if (params.confirmSpend !== true) {
    throw new CloudControlError(
      "spend_confirmation_required",
      `This project has no workspace to run in. A new one on ${prepared.providerLabel} would be created, and its compute is billed while it runs.`,
      "Pass --confirm-spend to create it.",
    );
  }
  await authorizeRoutineCompute(`create a new cloud VM for ${project.fullName} on ${prepared.providerLabel}. Its compute is billed while it runs.`, "Create VM");
  const idempotencyKey = text(params, "idempotencyKey");
  if (idempotencyKey) {
    prepared.pending.idempotencyKey = idempotencyKey;
    prepared.pending.request.idempotencyKey = idempotencyKey;
  }
  const snapshot = await confirmCloudCreate(prepared, { follow: false });
  return {
    created: "workspace",
    workspace: cloudWorkspaceKey(snapshot.workspace.orgId, snapshot.workspace.id),
    // The first session is the workspace's launch: it appears in sessions list once the runtime has started it.
    operationId: snapshot.operation.id,
    state: snapshot.workspace.state,
    quote,
  };
}

/** Stop, resume: the workspace menu's actions, for the people the menu offers them to. */
function assertLifecycle(item: CloudWorkspaceListItem) {
  if (!workspaceAuthority(item.workspace).lifecycle) throw forbidden(`${LIFECYCLE_ADMIN_REASON}.`);
  if (deletion(item)) throw new CloudControlError("cloud_workspace_deleting", "This workspace is being deleted.");
  if (archiving(item) || isArchived(item.workspace)) throw new CloudControlError("cloud_workspace_archived", "This workspace is archived.", "Unarchive it in TerminalX first.");
}

/**
 * How long stop and resume follow the other one, still running, before they
 * answer that the workspace is not where they start from. It comes before the
 * person is asked (up to 40 s), inside the 50 s the socket waits.
 */
export const LIFECYCLE_SETTLE_MS = 5_000;
const LIFECYCLE_POLL_MS = 1_000;

type Sleep = (ms: number) => Promise<void>;
const pause: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The workspace as the server lists it now. When the list cannot be read, the
 * row held is used: the server still refuses what the workspace's own state
 * does not allow.
 */
async function listedNow(target: { orgId: string; workspaceId: string; key: string }): Promise<CloudWorkspaceListItem> {
  await relistCloudCatalog(target.orgId).catch(() => undefined);
  const item = findCloudWorkspace(getCloudCatalog(), target.orgId, target.workspaceId);
  if (!item) throw notFound(`No cloud workspace ${target.key}.`, "List them with terminalx projects list --cloud.");
  return item;
}

/**
 * The workspace a stop or resume acts on, by the server's word and not the
 * list this window last read, which can be seconds old: a resume straight
 * after a stop was refused as "stopping" when the stop had already finished
 * (PRO-113). The opposite action, still running (`settling`), is followed for
 * a moment before the caller decides.
 */
async function lifecycleTarget(params: Params, settling: (item: CloudWorkspaceListItem) => boolean, sleep: Sleep, now: () => number) {
  const target = resolveWorkspace(required(params, "workspace"));
  let item = await listedNow(target);
  assertLifecycle(item);
  const deadline = now() + LIFECYCLE_SETTLE_MS;
  while (settling(item) && now() < deadline) {
    await sleep(LIFECYCLE_POLL_MS);
    item = await listedNow(target);
  }
  return { ...target, item };
}

/**
 * Where a stop or resume has got to, in the words `cloud stop` and `cloud
 * resume` answer with. The server says "provisioning" while either runs, so
 * its state is not passed on.
 */
function lifecycleState(item: CloudWorkspaceListItem | null, action: "suspend" | "resume"): "stopping" | "stopped" | "resuming" | "running" {
  if (action === "suspend") return item?.workspace.state === "suspended" && !stopping(item) ? "stopped" : "stopping";
  return item?.workspace.state === "ready" && !resuming(item) ? "running" : "resuming";
}

async function stop(params: Params, sleep: Sleep = pause, now: () => number = Date.now) {
  const target = await lifecycleTarget(params, resuming, sleep, now);
  const { item } = target;
  // Already stopped, or on its way: nothing more to ask for.
  if (stopping(item)) return { workspace: target.key, state: lifecycleState(item, "suspend"), operationId: item.latestOperation?.id ?? null, changed: false };
  if (item.workspace.state === "suspended") return { workspace: target.key, state: lifecycleState(item, "suspend"), changed: false };
  if (item.workspace.state !== "ready") {
    const activity = deriveCloudActivity(item);
    throw new CloudControlError("cloud_workspace_not_running", `This workspace is ${activity.label.toLowerCase()}; only a running one can be stopped.`, activity.tone === "changing" ? "Run the command again once it is running." : null);
  }
  // The caller must acknowledge that running agent turns end with the machine.
  if (params.confirmed !== true) throw new CloudControlError("confirmation_required", `Stopping ${item.workspace.name} ends any agent turn running in it. Everything is kept, and it can be resumed.`, "Pass --yes to stop it.");
  await authorizeRoutineCompute(`stop the cloud VM ${item.workspace.name}. Any agent turn running in it ends.`, "Stop VM");
  const requestedAt = Date.now();
  const snapshot = await api.cloudWorkspaceSuspend(target.workspaceId, cloudOrgArg(target.orgId));
  if (snapshot?.workspace) applyCloudSnapshot(snapshot, requestedAt);
  void refreshCloudCatalog(target.orgId);
  const after = snapshot?.workspace ? { workspace: snapshot.workspace, latestOperation: snapshot.operation } : null;
  return { workspace: target.key, state: lifecycleState(after, "suspend"), operationId: snapshot?.operation.id ?? null, changed: true };
}

/**
 * A resume by a bot's session (PRO-514): the bot's sessions in the workspace
 * come back in a mode no wider than its access allows now. Set at once on a
 * workspace this desktop is connected to and may configure; otherwise it
 * waits with the tab and goes with its next message, before the prompt.
 */
async function holdBotSessions(target: { orgId: string; workspaceId: string; key: string; item: CloudWorkspaceListItem }, hold: BotHold) {
  if (!hold.mode) return;
  const sessionIds = new Set(hold.sessions.map((key) => parseCloudWorkspaceKey(key)).filter((parsed) => parsed && cloudWorkspaceKey(parsed.orgId, parsed.workspaceId) === target.key).map((parsed) => parsed!.sessionId));
  const launchId = hold.launch ? (target.item.workspace.launch?.sessionId ?? null) : null;
  if (launchId) sessionIds.add(launchId);
  if (!sessionIds.size) return;
  const scope = { organizationId: target.orgId, workspaceId: target.workspaceId };
  await loadCloudAgents(scope).catch(() => undefined);
  const client = connectedCloudClient(target.key);
  for (const tab of getCloudAgents(scope).tabs) {
    if (!tab.info.sessionId || !sessionIds.has(tab.info.sessionId)) continue;
    const mode = heldMode(hold.mode, tab);
    if (mode === (tab.pendingConfig?.mode ?? tab.info.requestedPermissionMode ?? tab.info.permissionMode)) continue;
    try {
      await configureCloudAgentTab(scope, tab.tabId, { mode }, client);
    } catch {
      // Not set live (the runtime refused, or went away): it goes with the tab's next message instead.
      holdCloudAgentTabMode(scope, tab.tabId, mode);
    }
  }
}

async function resume(params: Params, sleep: Sleep = pause, now: () => number = Date.now) {
  const target = await lifecycleTarget(params, stopping, sleep, now);
  const { item } = target;
  const hold = botHoldOf(params);
  assertBotOrg(hold, target.orgId);
  if (hold) await holdBotSessions(target, hold);
  // Already running, or on its way: nothing is resumed twice.
  if (resuming(item)) return { workspace: target.key, state: lifecycleState(item, "resume"), operationId: item.latestOperation?.id ?? null, changed: false };
  if (machineRunning(item)) return { workspace: target.key, state: lifecycleState(item, "resume"), changed: false };
  if (item.workspace.state !== "suspended" || isOpen(item.latestOperation)) {
    throw new CloudControlError("cloud_workspace_not_stopped", `This workspace is ${deriveCloudActivity(item).label.toLowerCase()}; only a stopped one can be resumed.`, stopping(item) ? "Run the command again once it has stopped." : null);
  }
  await authorizeRoutineCompute(`wake the cloud VM ${item.workspace.name}, which starts billing its compute.`, "Wake VM");
  // The one explicit wake: the same call as the menu's Resume.
  await resumeCloudWorkspace(item);
  void refreshCloudCatalog(target.orgId);
  const after = findCloudWorkspace(getCloudCatalog(), target.orgId, target.workspaceId);
  return { workspace: target.key, state: lifecycleState(after, "resume"), operationId: after?.latestOperation?.id ?? null, changed: true };
}

/** For tests: `stop` and `resume` with their clock and sleep replaced. */
export const cloudLifecycleCommands = { stop, resume };

// ---- Team artifacts (PRO-158) ------------------------------------------------

/** The organization a team artifact command names, or the only one that has them. */
function artifactOrg(params: Params): { id: string; name: string } {
  const status = signedIn();
  const ready = new Set(teamArtifactOrgs(status));
  const orgs = (status.organizations ?? []).filter((org) => ready.has(org.id));
  const named = text(params, "org");
  if (named) {
    const wanted = named.toLowerCase();
    const slug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    const found = orgs.find((org) => org.id === named || org.name.toLowerCase() === wanted || slug(org.name) === wanted);
    if (!found) throw notFound(`No organization ${named} with team artifacts.`, "List them with terminalx cloud status.");
    return found;
  }
  if (orgs.length === 1) return orgs[0];
  if (!orgs.length) throw new CloudControlError("team_artifacts_unavailable", "Team artifacts are not available for this account yet.");
  throw invalid(`Name the organization with --org: ${orgs.map((org) => org.name).join(", ")}.`);
}

/** The slug a publish names: a template's, or `--slug`. */
function namedSlug(params: Params): { slug: string | null; template: boolean } {
  const template = text(params, "template");
  if (template) return { slug: template, template: true };
  return { slug: text(params, "slug") ?? null, template: false };
}

/**
 * Whether the named slug may be published to: free, or with `--new-version`
 * the person's own (or they are an admin). A slug in use is never added to
 * by default. Answers `adds` with the slug when it adds a version.
 */
async function slugClear(orgId: string, orgName: string, params: Params): Promise<string | null> {
  return (await slugState(orgId, orgName, params)).adds;
}

/** As {@link slugClear}, with the slug's state the publish is then held to on the server. */
async function slugState(orgId: string, orgName: string, params: Params): Promise<{ adds: string | null; expect: TeamArtifactExpect | null }> {
  const { slug } = namedSlug(params);
  if (!slug) return { adds: null, expect: null };
  const { artifacts } = await teamArtifactsApi.list(orgId);
  const existing = artifacts.find((item) => item.slug === slug);
  const newVersion = params.newVersion === true;
  if (!existing) {
    if (newVersion) throw notFound(`No team artifact @${slug} at ${orgName} to add a version to.`, "Leave out --new-version to publish a new one.");
    return { adds: null, expect: "new" };
  }
  if (!newVersion) {
    throw new CloudControlError("team_artifact_slug_taken", `@${slug} is already ${existing.title} at ${orgName}. Nothing was published.`,
      existing.canDelete ? "Add --new-version to publish this as its next version, or choose another slug." : "Choose another slug: only its author and admins can add a version of it.");
  }
  if (!existing.canDelete) throw new CloudControlError("team_artifact_publish_forbidden", `Only the author of @${slug} and admins can add a version of it. Nothing was published.`, "Choose another slug.");
  return { adds: slug, expect: { version: existing.version } };
}

/** Native code asks this before anything is read or asked: the organization, and whether the slug is free. */
async function artifactsPlan(params: Params) {
  const org = artifactOrg(params);
  const adds = await slugClear(org.id, org.name, params);
  return { orgId: org.id, orgName: org.name, adds };
}

/** Publish the file native code read, after it asked the person when the tab asks first. */
async function artifactsPublish(params: Params) {
  const orgId = required(params, "orgId");
  const org = signedIn().organizations?.find((item) => item.id === orgId);
  if (!org || !teamArtifactOrgs(signedIn()).includes(orgId)) throw new CloudControlError("team_artifacts_unavailable", "Team artifacts are not available for this organization.");
  // Asked again: a teammate may have taken the slug while the person was answering.
  // Held to on the server too: a slug taken or versioned between this check and the publish is refused there.
  const { expect } = await slugState(org.id, org.name, params);
  const contentType = required(params, "contentType") as TeamArtifactContentType;
  const content = typeof params.content === "string" ? params.content : "";
  const { slug, template } = namedSlug(params);
  const note = text(params, "note");
  const source = text(params, "source")?.replace(/\p{Cc}/gu, " ").slice(0, 120);
  const { artifact, created } = await teamArtifactsApi.publish(org.id, {
    title: required(params, "title").trim(),
    contentType,
    content,
    ...(slug ? { slug } : {}),
    ...(template ? { template: true } : {}),
    ...(note ? { note } : {}),
    ...(source ? { source } : {}),
    ...(expect ? { expect } : {}),
  }).catch((error: unknown) => {
    if (error && typeof error === "object" && (error as { code?: unknown }).code === "team_artifact_slug_taken") {
      throw new CloudControlError("team_artifact_slug_taken", `@${slug} changed at ${org.name} just now: a teammate published it or a new version of it. Nothing was published.`,
        "Run terminalx artifact show to see it, then publish again with --new-version or another slug.");
    }
    throw error;
  });
  noteTeamArtifact(org.id, { saved: artifact });
  return {
    orgId: org.id,
    orgName: org.name,
    created,
    id: artifact.id,
    slug: artifact.slug,
    title: artifact.title,
    version: artifact.version,
    template: artifact.template,
    message: `${created ? "Published" : `Published v${artifact.version} of`} ${artifact.title} for everyone at ${org.name}.`,
  };
}

/** A template or artifact by slug, with its current content: what an agent reads to fill it in. */
async function artifactsShow(params: Params) {
  const org = artifactOrg(params);
  const slug = required(params, "artifact").replace(/^@/, "");
  const { artifacts } = await teamArtifactsApi.list(org.id);
  const artifact = artifacts.find((item) => item.slug === slug);
  if (!artifact) throw notFound(`No team artifact @${slug} at ${org.name}.`);
  const { content } = await teamArtifactsApi.content(org.id, artifact.id, artifact.version);
  return { orgId: org.id, orgName: org.name, slug, title: artifact.title, template: artifact.template, version: artifact.version, contentType: artifact.contentType, content };
}

/** Run one `cloud.*` control command. Throws `CloudControlError` for a refusal. */
export async function handleCloudControl(action: string, params: Params = {}): Promise<unknown> {
  if (action === "status") return status();
  // Team artifacts have their own switch, checked in native code with the file and the tab's mode (PRO-158).
  if (action === "artifacts.plan") return artifactsPlan(params);
  if (action === "artifacts.publish") return artifactsPublish(params);
  if (action === "artifacts.show") return artifactsShow(params);
  assertAllowed();
  switch (action) {
    case "ssh-stream":
      return startWorkspaceSshProxy(params);
    case "projects.list":
      return projectsList(params);
    case "sessions.list":
      return sessionsList(params);
    case "sessions.create":
      return sessionsCreate(params);
    case "send":
      return send(params);
    case "read":
      return read(params);
    case "wait":
      return wait(params);
    case "stop":
      return stop(params);
    case "resume":
      return resume(params);
    default:
      throw new CloudControlError("unsupported", `This TerminalX does not know the cloud command ${action}.`, "Update TerminalX, or see terminalx cloud status for what it supports.");
  }
}

/** For tests: `wait` with its clock and sleep replaced. */
export const waitForCloudTab = wait;

interface ControlRequest {
  id: string;
  action: string;
  params: Params;
}

/** What goes back over the socket: the result, or the refusal in the CLI's own error shape. */
export async function answerCloudControl(action: string, params: Params): Promise<{ ok: true; result: unknown } | { ok: false; error: { code: string; message: string; recovery: string | null } }> {
  try {
    return { ok: true, result: await handleCloudControl(action, params ?? {}) };
  } catch (error) {
    if (error instanceof CloudControlError) return { ok: false, error: { code: error.code, message: error.message, recovery: error.recovery } };
    // The API's and the runtime's own refusals keep their codes (a role, a limit, a network failure).
    const code = error && typeof error === "object" && "code" in error && typeof (error as { code: unknown }).code === "string" ? (error as { code: string }).code : "cloud_error";
    // In words where the app has them (the running limit, a lost role, an unreachable service); the code stays for scripts.
    const said = error instanceof Error && error.message && error.message !== code ? error.message : null;
    return { ok: false, error: { code, message: said ?? (code === "cloud_error" ? "The cloud command failed." : lifecycleErrorMessage(code)), recovery: null } };
  }
}

let booted: Promise<void> | null = null;
export function bootCloudControl(): Promise<void> {
  return (booted ??= (async () => {
    try {
      void loadCloudControlSetting();
      await listen<ControlRequest>("cloud_control_request", (event) => {
        const { id, action, params } = event.payload;
        void answerCloudControl(action, params).then((result) => invoke("cloud_control_reply", { id, result }).catch(() => undefined));
      });
    } catch {
      /* outside a webview */
    }
  })());
}
