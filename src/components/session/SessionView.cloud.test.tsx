import { useEffect, useSyncExternalStore } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mouseClick } from "@/test/press";
import type { AgentEvent, Payload } from "@/types/events";
import type { AgentTabInfo, RuntimeSession, WorkspaceConnectionState, WorkspaceTransport } from "@terminalx/portable/workspace";
import type { RpcWireRequest } from "@terminalx/portable/rpc";
import type { CachedTab, OutboxEntry } from "@/lib/cloudAgentApi";
import type { CloudWorkspaceListItem } from "@/lib/api";
import type { SessionEntry } from "@/types/session";
import { guardedApi } from "@/test/guardedApi";

const mocks = vi.hoisted(() => ({
  guard: null as unknown as ReturnType<typeof import("@/test/guardedApi").guardedApi>,
  workspaceConnection: vi.fn(),
  catalog: { owner: "a@b.c", revision: "r", loaded: true, orgs: {} as Record<string, unknown>, createMemory: {}, notices: [] },
  prefs: { panelOpen: true, panelWidth: 360, panelTerminalOpen: false, panelTerminalDock: true, panelTerminalHeight: 260, sidebarOpen: true, lastModel: {}, lastEffort: {}, lastMode: "bypassPermissions", useWorktree: true } as Record<string, unknown>,
  prefListeners: new Set<() => void>(),
  /** This account's role in the session's organization. */
  role: "member",
  readiness: {} as Record<string, string[]>,
  accountContext: undefined as { scope: string; revision: string } | undefined,
  privacyReady: false,
  memberWorkspaces: false,
  /** Lists of the organization asked for by the session (never an attach or a resume). */
  refreshCatalog: vi.fn(async (_orgId?: string | null) => undefined),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: (command: string, args?: Record<string, unknown>) => mocks.guard.invoke(command, args) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("@/icons", () => new Proxy({}, { has: () => true, get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : () => null) }));
// The connection manager (CS-7) holds the connection; the native side still has it while it does.
vi.mock("@/lib/api", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/api")>()), workspaceConnection: mocks.workspaceConnection, hasWorkspaceConnection: () => true }));
vi.mock("@/lib/cloudCatalog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/cloudCatalog")>()),
  useCloudCatalog: () => mocks.catalog,
  refreshCloudCatalog: mocks.refreshCatalog,
}));
vi.mock("@/lib/account", () => {
  const account = { status: { state: "signed-in", identity: { name: null, email: "a@b.c", organization: "Acme", organizationId: "org-1" }, expiresAt: null, lastError: null, get context() { return mocks.accountContext; }, get phase2Readiness() { return mocks.readiness; }, get memberWorkspaces() { return mocks.memberWorkspaces; }, organizations: [{ id: "org-1", name: "Acme", cloud: { enabled: true, flags: {} }, get role() { return mocks.role; } }] } };
  return { useAccount: () => account, getAccount: () => account, subscribeAccount: () => () => undefined, refreshAccount: vi.fn() };
});
vi.mock("@/lib/dataPrivacy", async (original) => ({
  ...(await original<typeof import("@/lib/dataPrivacy")>()),
  useDataPrivacy: () => ({ enabled: false, ready: mocks.privacyReady, managed: false }),
}));
vi.mock("@/lib/theme", () => ({ useTheme: () => ({ resolvedMode: "dark" }) }));
vi.mock("@/lib/prefs", () => ({
  usePrefs: () => useSyncExternalStore((cb) => { mocks.prefListeners.add(cb); return () => mocks.prefListeners.delete(cb); }, () => mocks.prefs, () => mocks.prefs),
  getPrefs: () => mocks.prefs,
  setPrefs: vi.fn((patch: Record<string, unknown>) => {
    mocks.prefs = { ...mocks.prefs, ...patch };
    for (const cb of mocks.prefListeners) cb();
  }),
  subscribePrefs: (cb: () => void) => { mocks.prefListeners.add(cb); return () => mocks.prefListeners.delete(cb); },
}));
vi.mock("@/lib/notify", () => ({ noteStatusChange: vi.fn() }));
vi.mock("@/lib/mobileDriver", () => ({ useMobileDrivenTabs: () => new Set<string>() }));
vi.mock("@/lib/models", async (original) => ({
  // The pure helpers stay real; only the list and its loading are stubbed.
  ...(await original<typeof import("@/lib/models")>()),
  EFFORT_LABEL: {},
  DEFAULT_PERMISSION_MODE: "bypassPermissions",
  PERMISSION_MODES: [{ id: "bypassPermissions", label: "Bypass permissions", hint: "" }],
  useModels: () => [],
  loadModels: vi.fn(),
}));
vi.mock("@/components/computer/VncView", () => ({
  VncView: ({ openChannel }: { openChannel: () => { close(): void } }) => {
    useEffect(() => {
      const channel = openChannel();
      return () => channel.close();
    }, [openChannel]);
    return <div data-testid="fixture-desktop-vnc" />;
  },
}));
vi.mock("@/components/terminal/TerminalView", () => ({ TerminalView: ({ id }: { id: string }) => <div data-testid="xterm">{id}</div>, createTerminal: vi.fn() }));
vi.mock("@/components/raccoon/Raccoon", () => ({ RaccoonRunner: () => null, RaccoonScene: () => null }));
// The composer's own behaviour is covered by Composer.test; here it only needs its callbacks.
vi.mock("@/components/chat/Composer", () => ({
  Composer: (props: {
    draft: string;
    busy: boolean;
    onDraftChange: (v: string) => void;
    onSend: (t: string, i: unknown[]) => Promise<void>;
    onStop: () => void;
    onSetModel: (m: string) => void;
    onSetEffort: (e: string | null) => void;
    onSetMode: (m: string) => void;
    disabledReason?: string | null;
    settingsLockedReason?: string | null;
    settingsNote?: string | null;
    settingsNoteWarning?: boolean;
    canStop?: boolean;
    commands?: { key: string; load(): Promise<{ commands: { name: string }[]; note: string | null }> } | null;
    files?: { key: string; search(query: string, limit: number): Promise<{ path: string }[]> } | null;
    cwd?: string;
    allowSwarm?: boolean;
  }) => (
    <div data-testid="composer" data-cwd={props.cwd ?? ""} data-allow-swarm={props.allowSwarm ? "true" : "false"}>
      {props.disabledReason && <p role="note">{props.disabledReason}</p>}
      {props.settingsLockedReason && <p data-testid="settings-locked">{props.settingsLockedReason}</p>}
      {props.settingsNote && <p data-testid="settings-note" data-warning={props.settingsNoteWarning ? "true" : "false"}>{props.settingsNote}</p>}
      <textarea aria-label="Prompt" value={props.draft} onChange={(e) => props.onDraftChange(e.target.value)} />
      <button onClick={() => void Promise.resolve(props.onSend(props.draft, [])).then(() => props.onDraftChange(""), () => undefined)}>{props.busy ? "Queue" : "Send"}</button>
      {props.busy && props.canStop !== false && <button onClick={props.onStop}>Stop</button>}
      {/* A message with one attached image; a failed send keeps the draft, as the composer does. */}
      <button onClick={() => void Promise.resolve(props.onSend(props.draft, [{ mediaType: "image/png", data: "YWJj", name: "shot.png" }])).then(() => props.onDraftChange(""), () => undefined)}>Send with image</button>
      <button onClick={() => props.onSetModel("opus")}>Use opus</button>
      {/* What the `@` list would hold for "login". */}
      {props.files && (
        <button
          data-testid="find-files"
          onClick={(event) => {
            const button = event.currentTarget;
            void props.files!.search("login", 30).then((hits) => (button.dataset.found = hits.map((hit) => hit.path).join("|")));
          }}
        >
          Files
        </button>
      )}
      {/* What the `/` list would hold: the names the source gives, then its note. */}
      {props.commands && (
        <button
          data-testid="list-commands"
          data-key={props.commands.key}
          onClick={(event) => {
            const button = event.currentTarget;
            void props.commands!.load().then((list) => (button.dataset.listed = [...list.commands.map((command) => `/${command.name}`), list.note ?? ""].join("|")));
          }}
        >
          Commands
        </button>
      )}
      <button onClick={() => props.onSetEffort("high")}>Effort high</button>
      <button onClick={() => props.onSetMode("plan")}>Plan mode</button>
    </div>
  ),
}));

import { WorkspaceRpcClient } from "@terminalx/portable/workspace";
import { SessionView } from "./SessionView";
import { CloudSessionHost } from "./CloudSessionHost";
import { CloudStartSession, useCloudStart } from "./CloudStartSession";
import { IN_PROGRESS_LABELS, cloudConnectionChip, useCloudSession, workspaceStarting } from "@/lib/cloudSession";
import { resetCloudAgents } from "@/lib/cloudAgents";
import { TERMINAL_POLL_MS, cloudTerminalsOf, resetCloudTerminals, sessionTerminals } from "@/lib/cloudTerminals";
import { closeCloudConnection, resetCloudConnections } from "@/lib/cloudConnections";
import { resetCollab } from "@/lib/cloudCollab";
import { resetPeople } from "@/lib/cloudPeople";
import { clearSessionTabsUnder, selectSessionTab } from "@/lib/terminal";
import { resetCloudWakes } from "@/lib/sessionBackend";
import { getSessionStore, selectCloudSession, upsertSession } from "@/lib/sessions";
import { api } from "@/lib/api";
import { LocalPathLeakError, cloudSessionKey } from "@/types/target";
import { TooltipProvider } from "@/components/ui/tooltip";
import { resetPanelTabs } from "@/lib/panelTab";
import { resetPurged } from "@/lib/cloudLifecycle";
import { takeAgentLoginsRequest, takeAgentLoginsSignIn, takeOrganizationRequest } from "@/lib/settingsLinks";
import { learnDescriptors } from "@/test/cloudProviderDescriptors";

// The app has read its provider list, so a listed workspace's provider is
// known and nothing reads the list again behind the guarded API (PRO-415).
learnDescriptors();

mocks.guard = guardedApi();
// jsdom lays nothing out; the file tree scrolls its focused row into view.
Element.prototype.scrollIntoView ??= function scrollIntoView() {};
const guard = mocks.guard;

const ORG = "org-1";
const WS = "ws-1";
const KEY = cloudSessionKey(ORG, WS, "s-1");

const tabInfo = (fields: Partial<AgentTabInfo> = {}): AgentTabInfo => ({
  sessionId: "s-1",
  tabId: "t-1",
  title: "Fix login",
  harness: "claude",
  model: "",
  effort: null,
  permissionMode: "bypassPermissions",
  status: "idle",
  process: "running",
  pendingPermissions: [],
  followUps: [],
  lastSeq: 0,
  created: "2026-09-29T00:00:00Z",
  modified: "2026-09-29T00:00:00Z",
  ...fields,
});

let seq = 0;
const ev = (payload: Payload, tabId = "t-1"): AgentEvent => ({ id: `${tabId}-e${++seq}`, seq, sessionId: "s-1", tabId, harness: "claude", ts: "2026-09-29T00:00:00Z", payload });

function workspaceItem(state: CloudWorkspaceListItem["workspace"]["state"], authority: "manage" | "participate" = "manage"): CloudWorkspaceListItem {
  return {
    workspace: {
      id: WS,
      orgId: ORG,
      name: "login-fix",
      provider: "box",
      state,
      accessMode: "private",
      createdAt: 1,
      updatedAt: 1,
      releaseDisposition: null,
      authority,
      repositories: [{ identity: "github.com/acme/api", fullName: "acme/api", cloneUrl: "https://github.com/acme/api.git", primary: true }],
    },
    latestOperation: null,
  } as CloudWorkspaceListItem;
}

const runtimeSession = (): RuntimeSession => ({
  id: "s-1",
  projectPath: "/workspace/api",
  cwd: "/workspace/api",
  branch: "tx/login-fix",
  title: "Fix login redirect",
  created: "2026-09-29T00:00:00Z",
  modified: "2026-09-29T00:00:00Z",
  archived: false,
  pinned: false,
  tabs: [{ id: "t-1", harness: "claude", model: "", permissionMode: "bypassPermissions", status: "idle", created: "", modified: "" }],
});

/** A connected runtime behind the real workspace client. */
class FakeRuntime implements WorkspaceTransport {
  up = false;
  sent: RpcWireRequest[] = [];
  tabs: AgentTabInfo[] = [tabInfo()];
  /** What `session.list` answers. */
  sessions: RuntimeSession[] = [runtimeSession()];
  events: AgentEvent[] = [];
  repositories = [
    { repo: "api", branch: "tx/login-fix", head: "abc", remote: "origin", defaultBranch: "main" },
    { repo: "web", branch: "tx/login-fix", head: "def", remote: "origin", defaultBranch: "main" },
  ];
  /** What `pty.list` answers: one terminal of the session, one that belongs to no session. */
  terminals: Record<string, unknown>[] = [
    { ptyId: "p1", number: 1, epoch: "e1", pid: 1, cwd: "/workspace/api", cols: 80, rows: 24, createdAt: 1, offset: 0, exited: false, exitCode: null, control: "you", sessionId: "s-1" },
    { ptyId: "p2", number: 2, epoch: "e1", pid: 2, cwd: "/workspace", cols: 80, rows: 24, createdAt: 1, offset: 0, exited: false, exitCode: null, control: "you" },
  ];
  /** The runtime generation and process this fake is: a woken workspace is a new one of each. */
  generation = 3;
  epoch = "e1";
  private messages = new Set<(message: unknown) => void>();
  private states = new Set<(state: WorkspaceConnectionState) => void>();
  private subscription = 0;
  /** The newest `session.subscribe` this runtime answered. */
  private sessionSubscription: string | null = null;

  send(frame: RpcWireRequest): boolean {
    if (!this.up) return false;
    this.sent.push(frame);
    if (frame.method === "desktop.open" && this.pendingDesktopOpen) return true;
    const answer = this.answer(frame);
    queueMicrotask(() => {
      for (const listener of this.messages) listener(answer);
    });
    return true;
  }
  onMessage(listener: (message: unknown) => void) {
    this.messages.add(listener);
    return () => this.messages.delete(listener);
  }
  onState(listener: (state: WorkspaceConnectionState) => void) {
    this.states.add(listener);
    return () => this.states.delete(listener);
  }
  close() {}
  emit(state: WorkspaceConnectionState) {
    this.up = state.state === "connected";
    for (const listener of this.states) listener(state);
  }
  connect(authority: "manage" | "participate" = "manage") {
    this.emit({
      state: "connected",
      runtimeGeneration: this.generation,
      runtimeEpoch: this.epoch,
      runtimeVersion: "0.3.0",
      capabilities: ["pty/1", "pty/2", "fs/1", "git/1", "session/1", "session/2", "keys/1", "agents/1", ...this.composer(), ...(this.followUps ? (["follow-ups/1"] as const) : []), ...(this.pausesFollowUps ? (["follow-ups/2"] as const) : []), ...(this.transfer ? (["workspace-transfer/3"] as const) : []), ...(this.pendingDesktopOpen ? (["cloud-desktop/1"] as const) : [])],
      authority,
    });
  }
  /** #1328: whether the runtime takes changes to its held follow-ups (`follow-ups/1`). */
  followUps = false;
  /** Whether the runtime can pause and reorder them (`follow-ups/2`). */
  pausesFollowUps = false;
  transfer = false;
  pendingDesktopOpen = false;
  /** PRO-22: what `session.commands` answers; null is a runtime from before `composer/1`. */
  commands: { commands: { name: string; description: string; source: string }[]; restricted: boolean } | null = null;
  /** PRO-22: what `session.files` answers; null is a runtime from before `composer/2`. */
  files: { path: string; name: string; score: number }[] | null = null;
  /** PRO-22: whether the runtime takes images (`composer/3`). */
  images = false;
  private composer(): ("composer/1" | "composer/2" | "composer/3")[] {
    return [...(this.commands ? (["composer/1"] as const) : []), ...(this.files ? (["composer/2"] as const) : []), ...(this.images ? (["composer/3"] as const) : [])];
  }
  /** PRO-30: what `collab.state` answers on a runtime that granted `collab/1`. */
  collab: { you: Record<string, unknown>; participants: unknown[]; leases: unknown[] } | null = null;
  connectShared(you: { userId: string; role: string; canApprove: boolean }, authority: "manage" | "participate" = "participate") {
    this.collab ??= { you, participants: [], leases: [] };
    this.collab.you = you;
    this.emit({
      state: "connected",
      runtimeGeneration: this.generation,
      runtimeEpoch: this.epoch,
      runtimeVersion: "0.3.0",
      capabilities: ["pty/1", "pty/2", "fs/1", "git/1", "session/1", "session/2", "keys/1", "agents/1", "collab/1", ...this.composer()],
      authority,
      you: { ...you, listed: true },
    } as WorkspaceConnectionState);
  }
  methods(name: string) {
    return this.sent.filter((frame) => frame.method === name);
  }
  /** A notification from the runtime (`collab.you`, `notes.posted`, …). */
  notify(event: string, params: Record<string, unknown>) {
    for (const listener of this.messages) listener({ event, params });
  }
  /** A live transcript event on the newest session subscription. */
  stream(event: AgentEvent) {
    this.notify("session.event", { subscriptionId: this.sessionSubscription, cursor: `${this.generation}:${event.seq}`, event });
  }
  private answer(frame: RpcWireRequest) {
    const params = (frame.params ?? {}) as Record<string, unknown>;
    const ok = (result: unknown) => ({ id: frame.id, ok: true, result });
    switch (frame.method) {
      case "desktop.open":
        return ok({ streamId: `desktop-${this.methods("desktop.open").length}`, window: 262144, maxWriteBytes: 32768 });
      case "desktop.close":
        return ok({});
      case "session.tabs":
        return ok({ tabs: this.tabs });
      case "session.list":
        return ok({ sessions: this.sessions });
      case "session.subscribe":
        this.sessionSubscription = `sub-${++this.subscription}`;
        return ok({ subscriptionId: this.sessionSubscription, events: this.events.map((event) => ({ cursor: `${this.generation}:${event.seq}`, event })), cursor: `${this.generation}:${this.events.at(-1)?.seq ?? 0}` });
      case "session.commands":
        return ok(this.commands);
      case "session.files":
        return ok({ files: this.files });
      case "session.attach":
        return ok({ attachmentId: params.attachmentId, size: 3, complete: params.last });
      case "session.nudge":
      case "session.markRead":
      case "session.unsubscribe":
        return ok({});
      case "session.configure":
        return ok({ tab: { ...this.tabs[0], ...(params.model ? { model: params.model } : {}), ...(params.effort ? { effort: params.effort } : {}), ...(params.mode ? { permissionMode: params.mode } : {}) } });
      case "collab.state":
        return this.collab ? ok(this.collab) : { id: frame.id, ok: false, error: { code: "method_not_found", message: frame.method } };
      case "presence.update":
        return ok({});
      case "lease.acquire":
      case "lease.takeOver": {
        const lease = { tabId: String(params.tabId), holderId: String(this.collab?.you.userId), acquiredAt: 1, expiresAt: Date.now() + 60_000 };
        if (this.collab) this.collab.leases = [lease];
        return ok({ lease });
      }
      case "notes.list":
        return ok({ notes: [], more: false });
      case "runtime.agents":
        return ok({ agents: [{ id: "claude", name: "Claude Code", caps: {}, models: [], modes: [], defaultMode: "bypassPermissions" }] });
      case "pty.list":
        return ok({ epoch: this.epoch, terminals: this.terminals });
      case "pty.attach":
        return ok({ subscriptionId: `sub-${++this.subscription}`, epoch: this.epoch, offset: 0, data: "", truncated: false, exited: false, control: "you", cols: 80, rows: 24 });
      case "git.repositories":
        return ok({ repositories: this.repositories });
      case "git.status":
        return ok({ repository: true, repo: params.repo, branch: "tx/login-fix", head: "abc", upstream: null, ahead: 0, behind: 0, defaultBranch: "main", aheadOfBase: 1, dirty: true, operation: null, conflicted: [], files: [] });
      case "git.reviewRange":
        return ok({ target: "main", base: "base-tree", head: "live-tree" });
      case "git.changesBetween":
      case "git.workingChanges":
        return ok({ head: "abc", files: [{ path: `${String(params.repo)}/src/login.ts`, status: "modified", additions: 3, deletions: 1 }], truncated: false });
      case "git.log":
        return ok({ commits: [] });
      case "git.branches":
        return ok({ branches: [], current: "tx/login-fix", defaultBranch: "main" });
      case "git.prs":
        return ok({ branch: "tx/login-fix", prs: [] });
      case "fs.list":
        return ok({ path: "", entries: [{ name: "README.md", path: "README.md", kind: "file" }] });
      case "fs.watch":
        return ok({ subscriptionId: `sub-${++this.subscription}` });
      default:
        return { id: frame.id, ok: false, error: { code: "method_not_found", message: frame.method } };
    }
  }
}

let runtime: FakeRuntime;
let client: WorkspaceRpcClient;
let activate: ReturnType<typeof vi.fn>;
let cache: Record<string, CachedTab>;
let outbox: OutboxEntry[];
let enqueued: { kind: string; tabId: string; payload: Record<string, unknown> }[];

function cloudHandlers() {
  guard.handlers = {
    phase2_desktop_contracts_available: () => false,
    organization_members_in: ({ orgId }) => {
      expect(orgId).toBe(ORG);
      return guard.handlers.organization_members?.({}) ?? { members: [], pendingInvites: [], viewerRole: "member", canManageMembers: false, contextRevision: "" };
    },
    cloud_agent_cache_load: () => ({ tabs: cache }),
    cloud_agent_cache_save: () => undefined,
    cloud_agent_outbox: () => outbox,
    // The runtime applies a held follow-up's change at once (#1328).
    cloud_agent_outbox_sync: () => (outbox = outbox.map((entry) => (entry.kind === "follow-up" ? { ...entry, state: "applied" } : entry))),
    cloud_agent_checkpoints: () => [],
    cloud_agent_checkpoint: () => null,
    cloud_agent_enqueue: (args) => {
      const payload = args.payload as Record<string, unknown>;
      enqueued.push({ kind: String(args.kind), tabId: String(args.tabId), payload });
      const entry: OutboxEntry = {
        clientCommandId: `cmd-${enqueued.length}`,
        tabId: String(args.tabId),
        kind: args.kind as OutboxEntry["kind"],
        text: (payload.text as string) ?? null,
        requestId: (payload.requestId as string) ?? null,
        state: "queued",
        wake: "queued",
        createdAt: 1,
        updatedAt: 1,
      };
      outbox = [...outbox, entry];
      return entry;
    },
    // Reading a Git identity is local but pathless: commits carry it.
    git_identity: () => ({ name: "Ada", email: "ada@example.com" }),
    // Personal review notes live in desktop app data, keyed by workspace/repo.
    // The command does not read checkout files; those still go through runtime Git.
    review_comments: () => [],
  };
}

/** A list item from an API that takes the `follow-up` mailbox kind (terminalx-saas#289). */
function withFollowUpKind(item: CloudWorkspaceListItem): CloudWorkspaceListItem {
  return { ...item, workspace: { ...item.workspace, agentCommandKinds: ["send", "steer", "stop", "permission-decision", "follow-up"] } };
}

function setCatalog(item: CloudWorkspaceListItem) {
  mocks.catalog.orgs = { [ORG]: { orgId: ORG, workspaces: [item], repositories: null, repositoriesAt: null, quota: null, fetchedAt: 1, requestedAt: Date.now(), source: "live", error: null } };
}

/** SessionView itself, fed the cloud model, exactly as AppShell's host does. */
function CloudHarness({ showLegacyHeaderActions = false }: { showLegacyHeaderActions?: boolean }) {
  const cloud = useCloudSession(KEY);
  if (!cloud) return null;
  return <SessionView session={cloud.session} cloud={cloud} sidebarOpen onToggleSidebar={() => undefined} showLegacyHeaderActions={showLegacyHeaderActions} />;
}

const wrap = (node: React.ReactNode) => <TooltipProvider>{node}</TooltipProvider>;

beforeEach(() => {
  guard.reset();
  cache = {};
  outbox = [];
  enqueued = [];
  cloudHandlers();
  runtime = new FakeRuntime();
  client = new WorkspaceRpcClient(runtime);
  activate = vi.fn(async () => undefined);
  mocks.workspaceConnection.mockReset();
  mocks.workspaceConnection.mockImplementation(async () => ({ target: { kind: "cloud", organizationId: ORG, workspaceId: WS }, client, activate, close: vi.fn() }));
  mocks.prefs = { ...mocks.prefs, panelOpen: true, panelTerminalOpen: false, panelTerminalDock: true };
  mocks.refreshCatalog.mockClear();
  mocks.role = "member";
  mocks.readiness = {};
  mocks.accountContext = undefined;
  mocks.privacyReady = false;
  mocks.memberWorkspaces = false;
  setCatalog(workspaceItem("ready"));
  // Tab selection is per session key and outlives a render.
  selectSessionTab(KEY, { kind: "agent", id: "t-1" });
});

afterEach(() => {
  cleanup();
  resetCloudAgents();
  resetCloudTerminals();
  resetCloudWakes();
  resetCloudConnections();
  resetCollab();
  resetPanelTabs();
  resetPurged();
  client.close();
  vi.useRealTimers();
});

const composer = () => screen.getByTestId("composer");
/** The session's terminals as the store has them (the tab strip's and the sidebar's source). */
const getCloudSessionTerminals = () => sessionTerminals(cloudTerminalsOf(`cloud:${ORG}:${WS}`).terminals, "s-1").map((terminal) => terminal.title);

async function openConnected(authority: "manage" | "participate" = "manage", options?: { showLegacyHeaderActions?: boolean }) {
  runtime.tabs = [tabInfo()];
  render(wrap(<CloudHarness showLegacyHeaderActions={options?.showLegacyHeaderActions} />));
  await waitFor(() => expect(mocks.workspaceConnection).toHaveBeenCalled());
  await act(async () => runtime.connect(authority));
  await screen.findByText("Fix login redirect");
}

describe("cloud desktop in the Right Sidebar", () => {
  it("stays held until data privacy readiness is known, and never renders a center Session/Desktop tab bar", async () => {
    mocks.privacyReady = false;
    mocks.readiness = { "other-org": ["cloud.desktop.v1"] };
    await openConnected();
    expect(screen.queryByRole("tablist", { name: "Cloud workspace view" })).toBeNull();
    expect(screen.queryByTestId("hub-open-computer")).toBeNull();
    expect(runtime.sent.some(({ method }) => method === "desktop.open")).toBe(false);
  });

  it("offers Desktop in the Right Sidebar Hub by default without a center tab bar and stays opt-in until clicked", async () => {
    mocks.privacyReady = true;
    mocks.readiness = {};
    await openConnected();
    expect(screen.queryByRole("tablist", { name: "Cloud workspace view" })).toBeNull();
    expect(screen.queryByTestId("cloud-desktop-side-by-side-btn")).toBeNull();
    const computerHubRow = await screen.findByTestId("hub-open-computer");
    expect(computerHubRow.textContent).toContain("Desktop & Browser");
    expect(screen.queryByTestId("hub-open-browser")).toBeNull();
    expect(screen.queryByTestId("hub-open-swarm")).toBeNull();
    expect(runtime.sent.some(({ method }) => method === "desktop.open")).toBe(false);
  });

  it("opens Cloud Desktop in the Right Sidebar beside active chat and keeps the stream across right-panel tab switches", async () => {
    mocks.privacyReady = true;
    mocks.readiness = { [ORG]: ["cloud.desktop.v1"] };
    runtime.pendingDesktopOpen = true;
    await openConnected();

    fireEvent.click(await screen.findByTestId("hub-open-computer"));
    expect(screen.getByTestId("panel-core-tab-computer").textContent).toBe("Desktop");
    expect(screen.getByTestId("panel-cloud-desktop")).toBeTruthy();
    await waitFor(() => expect(runtime.sent.filter(({ method }) => method === "desktop.open")).toHaveLength(1));
    const rfb = screen.getByTestId("fixture-desktop-vnc");
    // Switching Right Panel tabs preserves the mounted Desktop VNC stream.
    fireEvent.click(screen.getByTestId("right-panel-new-tab"));
    fireEvent.click(screen.getByTestId("hub-open-files"));
    expect(screen.getByTestId("panel-cloud-desktop").className).toContain("hidden");
    fireEvent.click(screen.getByTestId("panel-core-tab-computer"));
    expect(screen.getByTestId("fixture-desktop-vnc")).toBe(rfb);
    expect(runtime.sent.filter(({ method }) => method === "desktop.open")).toHaveLength(1);
  });

  it("starts Desktop in the Right Sidebar on a late offer and replaces control with watch after a downgrade", async () => {
    mocks.privacyReady = true;
    mocks.readiness = { [ORG]: ["cloud.desktop.v1"] };
    render(wrap(<CloudHarness />));
    await waitFor(() => expect(mocks.workspaceConnection).toHaveBeenCalled());
    await act(async () => runtime.connectShared({ userId: "u-me", role: "driver", canApprove: true }));
    await screen.findByText("Fix login redirect");
    fireEvent.click(await screen.findByTestId("hub-open-computer"));
    expect(screen.getByText("Cloud desktop is unavailable in this runtime.")).toBeTruthy();
    await act(async () => runtime.notify("desktop.available", {
      runtimeGeneration: runtime.generation - 1,
      runtimeEpoch: runtime.epoch,
    }));
    expect(runtime.methods("desktop.open")).toHaveLength(0);
    await act(async () => runtime.notify("desktop.available", {
      runtimeGeneration: runtime.generation,
      runtimeEpoch: runtime.epoch,
    }));
    await waitFor(() => expect(runtime.methods("desktop.open").map((frame) => frame.params)).toEqual([{ control: true }]));
    const initial = screen.getByTestId("fixture-desktop-vnc");

    const you = { userId: "u-me", role: "viewer", canApprove: false, listed: true };
    runtime.collab!.you = you;
    await act(async () => runtime.notify("collab.you", { you }));
    await waitFor(() => expect(runtime.methods("desktop.open").map((frame) => frame.params)).toEqual([
      { control: true }, { control: false },
    ]));
    expect(runtime.methods("desktop.close").map((frame) => frame.params)).toContainEqual({ streamId: "desktop-1" });
    const watch = screen.getByTestId("fixture-desktop-vnc");
    expect(watch).not.toBe(initial);
  });

  it("is opt-in and shows an older runtime without starting a display", async () => {
    mocks.privacyReady = true;
    mocks.readiness = { [ORG]: ["cloud.desktop.v1"] };
    await openConnected();
    expect(screen.queryByTestId("cloud-desktop")).toBeNull();
    fireEvent.click(await screen.findByTestId("hub-open-computer"));
    expect(await screen.findByText("Cloud desktop is unavailable in this runtime.")).toBeTruthy();
    expect(runtime.sent.some(({ method }) => method === "desktop.open")).toBe(false);
    expect(screen.getByTestId("cloud-desktop")).toBeTruthy();
  });
});

describe("transfer to local", () => {
  beforeEach(() => {
    mocks.accountContext = { scope: "scope", revision: mocks.catalog.revision };
  });

  it("keeps the action held when a different organisation is ready", async () => {
    mocks.privacyReady = true;
    mocks.readiness = { "other-org": ["cloud.workspaces.transfer-to-local.v1"] };
    runtime.transfer = true;
    await openConnected();
    expect(screen.queryByRole("button", { name: "Move to this computer…" })).toBeNull();
  });

  it("offers the action to a manager with readiness and the negotiated attachment", async () => {
    mocks.privacyReady = true;
    mocks.readiness = { [ORG]: ["cloud.workspaces.transfer-to-local.v1"] };
    runtime.transfer = true;
    await openConnected();
    fireEvent.click(await screen.findByRole("button", { name: "Move to this computer…" }));
    expect(await screen.findByRole("dialog", { name: /^Move .+ to this computer$/ })).toBeTruthy();
    expect(runtime.sent.some(({ method }) => method === "transfer.open")).toBe(false);
  });
});

describe("the same SessionView for local and cloud sessions", () => {
  it("keeps details/restart/copy held in the cloud location without waking compute", async () => {
    guard.handlers.cloud_schedules = () => { throw new Error("Schedules not offered in this fixture"); };
    await openConnected();
    expect(screen.queryByRole("button", { name: "Workspace details" })).toBeNull();
    await mouseClick(screen.getByTestId("session-location"));
    expect(screen.queryByText("Restart workspace…")).toBeNull();
    expect(screen.queryByText("Copy machine ID")).toBeNull();
    expect(guard.calls.filter((call) => ["cloud_workspace_details", "cloud_workspace_restart"].includes(call.command))).toEqual([]);
    expect(mocks.workspaceConnection.mock.calls.every((call) => call[1] === "connect")).toBe(true);
    expect(guard.violations).toEqual([]);
  });
  it("restores cloud usage exhaustion without retry when reopening the session", async () => {
    const message = "Model allowance exhausted · resets at 11pm";
    runtime.events = [
      ev({ type: "rate_limited", status: "rejected", window: "seven_day", resetsAt: Date.now() + 3_600_000, message }),
      ev({ type: "recovery", kind: "usage_limit" }),
    ];
    await openConnected();
    expect(await screen.findByText(message)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /retry/i, hidden: true })).toBeNull();
    cleanup();
    render(wrap(<CloudHarness />));
    expect(await screen.findByText(message)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /retry/i, hidden: true })).toBeNull();
    expect(guard.violations).toEqual([]);
  });

  it("renders a local session and a cloud session with one component", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    guard.handlers.session_share_status = () => ({ active: false, links: [], people: [], leases: [], notes: [], activity: [], queue: [] });
    guard.strict = false;
    guard.local = () => [];
    guard.handlers.review_range = () => ({ target: "main", base: "base-tree", head: "live-tree" });
    guard.handlers.changes_between = () => [];
    guard.handlers.work_status = () => ({ isRepo: true, dirty: false, branch: "main", ahead: 0, behind: 0 });
    // No merge in progress, as the native side answers for a checkout without MERGE_HEAD.
    guard.handlers.unfinished_merge = () => null;
    const local: SessionEntry = {
      id: "local-1",
      projectPath: "/Users/me/api",
      cwd: "/Users/me/api",
      branch: "main",
      title: "Local work",
      created: "",
      modified: "",
      archived: false,
      pinned: false,
      worktreeRemoved: false,
      tabs: [{ id: "lt-1", harness: "claude", model: "", permissionMode: "bypassPermissions", status: "idle", created: "", modified: "" }],
    };
    upsertSession(local);
    const { unmount } = render(wrap(<SessionView session={local} sidebarOpen onToggleSidebar={() => undefined} />));
    // The default calm local header shows project / title with branch metadata on hover.
    expect((await screen.findByTestId("session-title")).textContent).toBe("Local work");
    expect(screen.getByTestId("session-title").getAttribute("title")).toContain("main");
    expect(screen.queryByTestId("session-location")).toBeNull();
    // A local tab keeps its cwd for slash commands and @-mentions.
    expect(composer().dataset.cwd).toBe("/Users/me/api");
    unmount();

    guard.reset();
    cloudHandlers();
    runtime.events = [ev({ type: "user_message", text: "why does login loop?", queued: false })];
    await openConnected();
    expect(screen.getByTestId("session-location").textContent).toContain("Cloud · Boat · Acme");
    expect(screen.getByTestId("session-connection").textContent).toContain("Live");
    expect(await screen.findByText("why does login loop?")).toBeTruthy();
    expect(screen.getByText("acme/api")).toBeTruthy();
    // A VM path never becomes a local cwd.
    expect(composer().dataset.cwd).toBe("");
    // Closing the local view must stop its branch polling before cloud takes over.
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(guard.violations).toEqual([]);
  });

  it("shows the session's cloud terminals in the Right Sidebar dock, and not the workspace's other terminals", async () => {
    await openConnected();
    await waitFor(() => expect(runtime.methods("pty.list").length).toBeGreaterThan(0));
    const dock = await screen.findByTestId("cloud-terminal-dock");
    fireEvent.click(within(dock).getByRole("tab", { name: "Terminal 1" }));
    expect((await within(dock).findByTestId("xterm")).textContent).toBe(`cloud:cloud:${ORG}:${WS}:p1`);
    expect(within(dock).queryByRole("tab", { name: "Terminal 2" })).toBeNull();
    expect(guard.violations).toEqual([]);
  });
});

describe("cloud session actions", () => {
  it("shows a terminal someone else opens in the session inside the Right Sidebar dock without reopening it", async () => {
    // Only the poll's interval is faked: everything else runs as it does.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      await openConnected();
      await waitFor(() => expect(getCloudSessionTerminals()).toEqual(["Terminal 1"]));
      const lists = runtime.methods("pty.list").length;
      // Another person opens a terminal for this session on the runtime.
      runtime.terminals = [...runtime.terminals, { ptyId: "p3", number: 3, epoch: "e1", pid: 3, cwd: "/workspace/api", cols: 80, rows: 24, createdAt: 2, offset: 0, exited: false, exitCode: null, control: "other", controllerId: "u-bob", sessionId: "s-1" }];
      await act(async () => {
        await vi.advanceTimersByTimeAsync(TERMINAL_POLL_MS);
      });
      await waitFor(() => expect(getCloudSessionTerminals()).toEqual(["Terminal 1", "Terminal 3"]));
      expect(runtime.methods("pty.list").length).toBe(lists + 1);
      const dock = await screen.findByTestId("cloud-terminal-dock");
      fireEvent.click(within(dock).getByRole("tab", { name: "Terminal 3" }));
      expect((await within(dock).findByTestId("xterm")).textContent).toBe(`cloud:cloud:${ORG}:${WS}:p3`);
    } finally {
      vi.useRealTimers();
    }
  });

  // O7 of the live check: Bob had the session open on its first tab without having picked a tab.
  // Alice added a tab; the runtime made it the session's active tab, and Bob's view moved to it.
  for (const order of ["the tab list first", "the session list first"] as const) {
    it(`stays on the tab it shows when someone else adds a tab (${order})`, async () => {
      // This person opened the session from its row: no tab was picked here.
      clearSessionTabsUnder(KEY);
      runtime.sessions = [{ ...runtimeSession(), activeTab: "t-1" }];
      await openConnected("participate");
      const panel = (tabId: string) => `session-agent-panel-${tabId}`;
      const shown = () => [...document.querySelectorAll('[role="tabpanel"]:not([aria-hidden="true"])')].map((node) => node.id);
      await waitFor(() => expect(runtime.methods("session.list").length).toBeGreaterThan(0));
      await act(async () => {});
      expect(shown()).toEqual([panel("t-1")]);

      // Someone else adds an agent tab. The runtime makes it the session's active tab and tells everyone.
      const listed = runtimeSession();
      const session: RuntimeSession = { ...listed, activeTab: "t-2", tabs: [...listed.tabs, { ...listed.tabs[0], id: "t-2" }] };
      runtime.tabs = [tabInfo(), tabInfo({ tabId: "t-2", title: null, process: "not-started" })];
      runtime.sessions = [session];
      const updates = [() => runtime.notify("session.tabs", { tabs: runtime.tabs }), () => runtime.notify("session.sessions", { sessions: [session] })];
      if (order === "the session list first") updates.reverse();
      for (const update of updates) await act(async () => update());
      // The new tab is there, and this view is still on the one it showed.
      await waitFor(() => expect(document.getElementById(panel("t-2"))).not.toBeNull());
      expect(shown()).toEqual([panel("t-1")]);

      // Picking the new tab here still opens it, and then it is the one kept.
      act(() => selectSessionTab(KEY, { kind: "agent", id: "t-2" }));
      expect(shown()).toEqual([panel("t-2")]);
      await act(async () => runtime.notify("session.sessions", { sessions: [{ ...session, activeTab: "t-1" }] }));
      expect(shown()).toEqual([panel("t-2")]);
    });
  }

  it("opens on the session's active tab when no tab was picked here", async () => {
    clearSessionTabsUnder(KEY);
    const listed = runtimeSession();
    runtime.sessions = [{ ...listed, activeTab: "t-2", tabs: [...listed.tabs, { ...listed.tabs[0], id: "t-2" }] }];
    render(wrap(<CloudHarness />));
    await waitFor(() => expect(mocks.workspaceConnection).toHaveBeenCalled());
    runtime.tabs = [tabInfo(), tabInfo({ tabId: "t-2", title: "Second" })];
    await act(async () => runtime.connect("participate"));
    await waitFor(() => expect([...document.querySelectorAll('[role="tabpanel"]:not([aria-hidden="true"])')].map((node) => node.id)).toEqual(["session-agent-panel-t-2"]));
  });

  it("switches chats by key, and Close tab closes an idle one on the runtime but asks before a working one", async () => {
    clearSessionTabsUnder(KEY);
    const listed = runtimeSession();
    runtime.sessions = [{ ...listed, activeTab: "t-2", tabs: [...listed.tabs, { ...listed.tabs[0], id: "t-2" }] }];
    runtime.tabs = [tabInfo(), tabInfo({ tabId: "t-2", title: "Second", status: "in_progress" })];
    render(wrap(<CloudHarness />));
    await waitFor(() => expect(mocks.workspaceConnection).toHaveBeenCalled());
    await act(async () => runtime.connect("manage"));
    const shown = () => [...document.querySelectorAll('[role="tabpanel"][aria-hidden="false"][id^="session-agent"]')].map((node) => node.id.slice("session-agent-panel-".length));
    const press = (key: string, code: string, shiftKey = false) => act(async () => { fireEvent.keyDown(document.body, { key, code, ctrlKey: true, shiftKey }); });
    const closed = () => runtime.sent.filter((frame) => frame.method === "session.close").map((frame) => (frame.params as { tabId?: string }).tabId);
    await waitFor(() => expect(shown()).toEqual(["t-2"]));
    await press("w", "KeyW");
    expect(closed()).toEqual([]);
    expect(shown()).toEqual(["t-2"]);
    await press("!", "Digit1", true);
    expect(shown()).toEqual(["t-1"]);
    await press("}", "BracketRight", true);
    expect(shown()).toEqual(["t-2"]);
    await press("{", "BracketLeft", true);
    await press("w", "KeyW");
    await waitFor(() => expect(closed()).toEqual(["t-1"]));
  });

  it("hides provider bar, prior provider timeline, turn provider badges, and swarm controls on multi-tab Cloud VM sessions", async () => {
    clearSessionTabsUnder(KEY);
    const listed = runtimeSession();
    runtime.sessions = [{
      ...listed,
      activeTab: "t-2",
      tabs: [
        ...listed.tabs,
        { ...listed.tabs[0], id: "t-2", harness: "codex" },
      ],
    }];
    runtime.tabs = [
      tabInfo({ tabId: "t-1", harness: "claude", title: "First" }),
      tabInfo({ tabId: "t-2", harness: "codex", title: "Second" }),
    ];
    runtime.events = [
      ev({ type: "user_message", text: "check the build", queued: false }, "t-2"),
      ev({ type: "assistant_text", text: "all checks pass" }, "t-2"),
      ev({ type: "turn_completed", status: "ok", authFailed: false }, "t-2"),
    ];
    render(wrap(<CloudHarness />));
    await waitFor(() => expect(mocks.workspaceConnection).toHaveBeenCalled());
    await act(async () => runtime.connect("manage"));
    await screen.findByText("all checks pass");
    expect(screen.queryByTestId("session-provider-bar")).toBeNull();
    expect(screen.queryByTestId("prior-provider-timeline")).toBeNull();
    expect(screen.queryByTestId("turn-provider-badge")).toBeNull();
    expect(screen.queryByTestId("swarm-config-trigger")).toBeNull();
    expect(screen.getAllByTestId("composer").every((node) => node.dataset.allowSwarm === "false")).toBe(true);
  });

  it("keeps the chat inside the window: the tab's body is a flex column the transcript scrolls in", async () => {
    runtime.events = [ev({ type: "user_message", text: "a long transcript", queued: false })];
    await openConnected();
    const scroller = await waitFor(() => {
      const found = document.querySelector<HTMLElement>("[data-chat-scroller]");
      expect(found).toBeTruthy();
      return found!;
    });
    // jsdom lays nothing out (pnpm test:webkit-layout measures it); this is
    // the structure the layout depends on. The chat is `flex-1 min-h-0`, which
    // only bounds its height when every box up to the tab panel is a flex
    // column that may shrink. A plain block there let the transcript grow
    // past the window and take the composer with it.
    const panel = scroller.closest('[role="tabpanel"]')!;
    for (let node = scroller.parentElement!; node !== panel; node = node.parentElement!) {
      const classes = node.className.split(/\s+/);
      expect(classes, node.className).toContain("flex");
      expect(classes, node.className).toContain("min-h-0");
    }
    expect(panel.parentElement!.className).toContain("min-h-0");
  });

  it("sends, steers, stops, answers a permission and changes model, effort and mode", async () => {
    runtime.events = [
      ev({ type: "user_message", text: "clean up", queued: false }),
      ev({ type: "permission_requested", requestId: "req-9", toolUseId: "tool-1", toolName: "Bash", input: { command: "rm -rf build" }, options: [{ id: "allow", label: "Allow", kind: "allow_once" }, { id: "deny", label: "Deny", kind: "deny" }] } as Payload),
    ];
    runtime.tabs = [tabInfo({ status: "waiting" })];
    render(wrap(<CloudHarness />));
    await waitFor(() => expect(mocks.workspaceConnection).toHaveBeenCalled());
    await act(async () => runtime.connect());
    await screen.findByText("Fix login redirect");

    await waitFor(() => expect(runtime.methods("session.subscribe").length).toBeGreaterThan(0));
    await screen.findByTestId("permission-title");
    // Answer the permission.
    fireEvent.click(await screen.findByRole("button", { name: /^Allow/ }));
    await waitFor(() => expect(enqueued.find((entry) => entry.kind === "permission-decision")?.payload).toEqual({ requestId: "req-9", optionId: "allow" }));

    // The runtime resumes the turn after accepting the permission decision.
    runtime.tabs = [tabInfo({ status: "in_progress" })];
    await act(async () => runtime.notify("session.tabs", { tabs: runtime.tabs }));
    // Steer while the turn runs, then stop it.
    // A /goal is never steered past the composer's check (PRO-380).
    fireEvent.change(screen.getByLabelText("Prompt"), { target: { value: "/goal keep the tests green" } });
    expect(screen.queryByRole("button", { name: "Steer now" })).toBeNull();
    fireEvent.change(screen.getByLabelText("Prompt"), { target: { value: "use the staging config" } });
    fireEvent.click(screen.getByRole("button", { name: "Steer now" }));
    await waitFor(() => expect(enqueued.find((entry) => entry.kind === "steer")?.payload).toEqual({ text: "use the staging config" }));
    fireEvent.click(within(composer()).getByRole("button", { name: "Stop" }));
    await waitFor(() => expect(enqueued.some((entry) => entry.kind === "stop")).toBe(true));

    // Model, effort and mode go to the live runtime.
    fireEvent.click(screen.getByRole("button", { name: "Use opus" }));
    fireEvent.click(screen.getByRole("button", { name: "Effort high" }));
    fireEvent.click(screen.getByRole("button", { name: "Plan mode" }));
    await waitFor(() => expect(runtime.methods("session.configure").map((frame) => frame.params)).toEqual([
      expect.objectContaining({ sessionId: "s-1", tabId: "t-1", model: "opus" }),
      expect.objectContaining({ sessionId: "s-1", tabId: "t-1", effort: "high" }),
      expect.objectContaining({ sessionId: "s-1", tabId: "t-1", mode: "plan" }),
    ]));

    // Send goes through the mailbox and nudges the live runtime.
    fireEvent.change(screen.getByLabelText("Prompt"), { target: { value: "now run the tests" } });
    fireEvent.click(within(composer()).getByRole("button", { name: "Queue" }));
    await waitFor(() => expect(enqueued.find((entry) => entry.kind === "send")?.payload).toEqual({ text: "now run the tests" }));
    await waitFor(() => expect(runtime.methods("session.nudge").length).toBeGreaterThan(0));
    // Connected: nothing needed waking.
    expect(activate).not.toHaveBeenCalled();
    expect(guard.violations).toEqual([]);
  });

  it("#1328: the runtime's held follow-ups are in the tray, where one is edited, deleted or sent now through the mailbox", async () => {
    setCatalog(withFollowUpKind(workspaceItem("ready")));
    runtime.followUps = true;
    runtime.events = [ev({ type: "user_message", text: "clean up", queued: false })];
    runtime.tabs = [tabInfo({ status: "in_progress", followUps: [
      { clientCommandId: "cmd-a", text: "then run the tests", actorId: null },
      { clientCommandId: "cmd-b", text: "and deploy", actorId: null, images: 1 },
    ] })];
    render(wrap(<CloudHarness />));
    await waitFor(() => expect(mocks.workspaceConnection).toHaveBeenCalled());
    await act(async () => runtime.connect());
    const tray = await screen.findByRole("region", { name: "Held follow-ups" });
    expect(within(tray).getByText("then run the tests")).toBeTruthy();
    expect(within(tray).getByText("Image")).toBeTruthy();
    // In the tray, not drawn again as Queued cards in the chat.
    expect(screen.queryByTestId("cloud-pending-messages")).toBeNull();
    // The runtime keeps them in the order they were sent and never pauses them: said, not offered.
    expect(within(tray).getByRole("button", { name: /Pause queue/ }).hasAttribute("disabled")).toBe(true);
    expect(within(tray).getByRole("button", { name: "Drag follow-up 1" }).getAttribute("title")).toMatch(/order they were sent/);

    fireEvent.click(within(tray).getByRole("button", { name: "Edit follow-up 1" }));
    fireEvent.change(within(tray).getByLabelText("Edit held follow-up"), { target: { value: "then run the unit tests" } });
    fireEvent.click(within(tray).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(enqueued.find((entry) => entry.kind === "follow-up")?.payload).toEqual({ op: "edit", followUpId: "cmd-a", text: "then run the unit tests" }));
    await waitFor(() => expect(within(tray).queryByTestId("held-editor")).toBeNull(), { timeout: 3_000 });

    fireEvent.click(within(tray).getByRole("button", { name: "Send follow-up 2 now" }));
    await waitFor(() => expect(enqueued.filter((entry) => entry.kind === "follow-up").map((entry) => entry.payload)).toContainEqual({ op: "release", followUpId: "cmd-b" }), { timeout: 3_000 });
    // The tray waits for each change's receipt before taking the next.
    await waitFor(() => expect(within(tray).getByRole("button", { name: "Delete follow-up 1" }).hasAttribute("disabled")).toBe(false), { timeout: 3_000 });
    fireEvent.click(within(tray).getByRole("button", { name: "Delete follow-up 1" }));
    await waitFor(() => expect(enqueued.filter((entry) => entry.kind === "follow-up").map((entry) => entry.payload)).toContainEqual({ op: "withdraw", followUpId: "cmd-a" }), { timeout: 3_000 });
    expect(guard.violations).toEqual([]);
  });

  it("says that the runtime's held follow-ups are paused, and resumes them", async () => {
    setCatalog(withFollowUpKind(workspaceItem("ready")));
    runtime.followUps = true;
    runtime.pausesFollowUps = true;
    const held = [{ clientCommandId: "cmd-a", text: "then run the tests", actorId: null }];
    runtime.tabs = [tabInfo({ status: "in_progress", followUps: held, followUpsPaused: true })];
    render(wrap(<CloudHarness />));
    await waitFor(() => expect(mocks.workspaceConnection).toHaveBeenCalled());
    await act(async () => runtime.connect());
    const tray = await screen.findByRole("region", { name: "Held follow-ups" });
    await waitFor(() => expect(within(tray).getByTestId("held-paused").textContent).toBe("Paused"));
    expect(within(tray).queryByText("Sends after agent finishes working")).toBeNull();
    fireEvent.click(within(tray).getByRole("button", { name: "Resume" }));
    await waitFor(() => expect(enqueued.find((entry) => entry.kind === "follow-up")?.payload).toEqual({ op: "pause", paused: false }));

    // The runtime's word decides, not the click.
    runtime.tabs = [tabInfo({ status: "in_progress", followUps: held })];
    await act(async () => runtime.notify("session.tabs", { tabs: runtime.tabs }));
    await waitFor(() => expect(within(tray).queryByTestId("held-paused")).toBeNull());
    expect(within(tray).getByText("Sends after agent finishes working")).toBeTruthy();
    expect(within(tray).getByRole("button", { name: /Pause queue/ })).toBeTruthy();
    expect(guard.violations).toEqual([]);
  });

  it("#1328: through an API that does not list the follow-up kind, there is no tray to change them in, whatever the runtime takes", async () => {
    runtime.followUps = true;
    runtime.tabs = [tabInfo({ status: "in_progress", followUps: [{ clientCommandId: "cmd-a", text: "then run the tests", actorId: null }] })];
    render(wrap(<CloudHarness />));
    await waitFor(() => expect(mocks.workspaceConnection).toHaveBeenCalled());
    await act(async () => runtime.connect());
    await screen.findByText("Fix login redirect");
    await waitFor(() => expect(runtime.methods("session.subscribe").length).toBeGreaterThan(0));
    expect(screen.queryByRole("region", { name: "Held follow-ups" })).toBeNull();
    // The message still shows as held, and a mid-turn message is still the runtime's to hold.
    fireEvent.change(screen.getByLabelText("Prompt"), { target: { value: "use the staging config" } });
    fireEvent.click(within(composer()).getByRole("button", { name: "Queue" }));
    await waitFor(() => expect(enqueued.map((entry) => entry.kind)).toEqual(["send"]));
  });

  it("#1328: with follow-ups sent now, a message mid-turn steers the running turn; holding sends it for the runtime to hold", async () => {
    setCatalog(withFollowUpKind(workspaceItem("ready")));
    runtime.followUps = true;
    runtime.tabs = [tabInfo({ status: "in_progress" })];
    render(wrap(<CloudHarness />));
    await waitFor(() => expect(mocks.workspaceConnection).toHaveBeenCalled());
    await act(async () => runtime.connect());
    await screen.findByText("Fix login redirect");
    const prefs = mocks.prefs as typeof mocks.prefs & { followUps?: "now" | "hold" };
    try {
      prefs.followUps = "now";
      fireEvent.change(screen.getByLabelText("Prompt"), { target: { value: "use the staging config" } });
      // Send already steers: no second way offered.
      expect(screen.queryByRole("button", { name: "Steer now" })).toBeNull();
      fireEvent.click(within(composer()).getByRole("button", { name: "Queue" }));
      await waitFor(() => expect(enqueued.map((entry) => entry.kind)).toEqual(["steer"]));
      // A command is never steered into a turn: it is held.
      fireEvent.change(screen.getByLabelText("Prompt"), { target: { value: "/compact" } });
      fireEvent.click(within(composer()).getByRole("button", { name: "Queue" }));
      await waitFor(() => expect(enqueued.map((entry) => [entry.kind, entry.payload.text])).toEqual([["steer", "use the staging config"], ["send", "/compact"]]));
    } finally {
      delete prefs.followUps;
    }
  });

  it("selecting a stopped session makes no resume; sending there wakes it exactly once and keeps the selection", async () => {
    setCatalog(workspaceItem("suspended"));
    cache["t-1"] = {
      tab: tabInfo({ status: "in_progress" }),
      events: [ev({ type: "user_message", text: "cached question", queued: false })],
      cursor: null,
      checkpoint: null,
      unread: false,
      completed: false,
      updatedAt: 1,
    };
    selectCloudSession(KEY);
    render(wrap(<CloudSessionHost sessionKey={KEY} sidebarOpen onToggleSidebar={() => undefined} />));
    await waitFor(() => expect(mocks.workspaceConnection).toHaveBeenCalled());
    await act(async () => runtime.emit({ state: "suspended" }));
    expect(await screen.findByText("cached question")).toBeTruthy();

    // Looking: connect only, never wake or resume.
    expect(mocks.workspaceConnection.mock.calls.map((call) => call[1])).toEqual(["connect"]);
    expect(activate).not.toHaveBeenCalled();
    expect(guard.calls.map((call) => call.command)).not.toContain("cloud_workspace_resume");
    expect(screen.getByTestId("session-connection").textContent).toContain("Stopped");
    // A stopped workspace is never shown as working: the composer is idle.
    expect(within(composer()).getByRole("button", { name: "Send" })).toBeTruthy();
    expect(screen.getByTestId("cloud-panel-offline")).toBeTruthy();

    // Sending, twice, while it wakes: two commands, one wake.
    for (const text of ["first", "second"]) {
      fireEvent.change(screen.getByLabelText("Prompt"), { target: { value: text } });
      fireEvent.click(within(composer()).getByRole("button", { name: "Send" }));
      await waitFor(() => expect(enqueued.filter((entry) => entry.kind === "send").map((entry) => entry.payload.text)).toContain(text));
    }
    await waitFor(() => expect(activate).toHaveBeenCalledTimes(1));
    expect(activate).toHaveBeenCalledWith("wake");
    expect(guard.calls.map((call) => call.command)).not.toContain("cloud_workspace_resume");
    expect(getSessionStore().selectedSessionId).toBe(KEY);
    expect(guard.violations).toEqual([]);
  });

  it("PRO-22: a runtime from before composer/1 offers no command list", async () => {
    await openConnected();
    expect(screen.queryByTestId("list-commands")).toBeNull();
    expect(runtime.methods("session.commands")).toEqual([]);
  });

  it("PRO-22: a stopped workspace is not woken, or asked, for its command list", async () => {
    runtime.commands = { commands: [{ name: "compact", description: "", source: "builtin" }], restricted: false };
    setCatalog(workspaceItem("suspended"));
    cache["t-1"] = { tab: tabInfo(), events: [ev({ type: "user_message", text: "cached question", queued: false })], cursor: null, checkpoint: null, unread: false, completed: false, updatedAt: 1 };
    selectCloudSession(KEY);
    render(wrap(<CloudSessionHost sessionKey={KEY} sidebarOpen onToggleSidebar={() => undefined} />));
    await waitFor(() => expect(mocks.workspaceConnection).toHaveBeenCalled());
    await act(async () => runtime.emit({ state: "suspended" }));
    const button = await screen.findByTestId("list-commands");
    fireEvent.click(button);
    await waitFor(() => expect(button.dataset.listed).toBe(""));
    expect(runtime.methods("session.commands")).toEqual([]);
    expect(activate).not.toHaveBeenCalled();
    expect(guard.calls.map((call) => call.command)).not.toContain("cloud_workspace_resume");
  });

  it("PRO-22: a view-only reader is offered no commands and no file list", async () => {
    runtime.commands = { commands: [{ name: "compact", description: "", source: "builtin" }], restricted: false };
    runtime.files = [{ path: "src/auth/login.rs", name: "login.rs", score: 1 }];
    setCatalog(workspaceItem("ready", "participate"));
    await openConnected("participate");
    expect(screen.queryByTestId("list-commands")).toBeNull();
    expect(screen.queryByTestId("find-files")).toBeNull();
    expect(runtime.methods("session.commands")).toEqual([]);
  });

  it("PRO-22: the composer's @ list searches the session's files on the runtime, and only while it is connected", async () => {
    runtime.files = [{ path: "src/auth/login.rs", name: "login.rs", score: 1 }];
    await openConnected();
    const button = screen.getByTestId("find-files");
    fireEvent.click(button);
    await waitFor(() => expect(button.dataset.found).toBe("src/auth/login.rs"));
    expect(runtime.methods("session.files").map((frame) => frame.params)).toEqual([{ sessionId: "s-1", query: "login", limit: 30 }]);
    // Stopped: the list is gone, and nothing wakes the workspace to bring it back.
    await act(async () => runtime.emit({ state: "suspended" }));
    await waitFor(() => expect(screen.queryByTestId("find-files")).toBeNull());
    expect(activate).not.toHaveBeenCalled();
    expect(guard.violations).toEqual([]);
  });

  it("PRO-22: an image is uploaded to the runtime, then the message names it", async () => {
    runtime.images = true;
    await openConnected();
    fireEvent.change(screen.getByLabelText("Prompt"), { target: { value: "what is this?" } });
    fireEvent.click(within(composer()).getByRole("button", { name: "Send with image" }));
    await waitFor(() => expect(enqueued.find((entry) => entry.kind === "send")).toBeTruthy());
    const attach = runtime.methods("session.attach").map((frame) => frame.params as Record<string, unknown>);
    expect(attach).toEqual([expect.objectContaining({ sessionId: "s-1", tabId: "t-1", mediaType: "image/png", name: "shot.png", offset: 0, data: "YWJj", last: true })]);
    expect(enqueued.find((entry) => entry.kind === "send")!.payload).toEqual({ text: "what is this?", images: [{ id: attach[0]!.attachmentId, mediaType: "image/png", name: "shot.png" }] });
    expect(guard.violations).toEqual([]);
  });

  it("PRO-22: a runtime that takes no images says so, and the message is not sent without them", async () => {
    await openConnected();
    fireEvent.change(screen.getByLabelText("Prompt"), { target: { value: "what is this?" } });
    fireEvent.click(within(composer()).getByRole("button", { name: "Send with image" }));
    await waitFor(() => expect(screen.getAllByRole("note").some((note) => note.textContent?.startsWith("Images need a newer workspace runtime"))).toBe(true));
    expect(enqueued).toEqual([]);
    expect(runtime.methods("session.attach")).toEqual([]);
    expect((screen.getByLabelText("Prompt") as HTMLTextAreaElement).value).toBe("what is this?");
  });

  it("PRO-22: images to a stopped workspace start it once and keep the message in the composer", async () => {
    runtime.images = true;
    setCatalog(workspaceItem("suspended"));
    cache["t-1"] = { tab: tabInfo(), events: [ev({ type: "user_message", text: "cached question", queued: false })], cursor: null, checkpoint: null, unread: false, completed: false, updatedAt: 1 };
    selectCloudSession(KEY);
    render(wrap(<CloudSessionHost sessionKey={KEY} sidebarOpen onToggleSidebar={() => undefined} />));
    await waitFor(() => expect(mocks.workspaceConnection).toHaveBeenCalled());
    await act(async () => runtime.emit({ state: "suspended" }));
    fireEvent.change(await screen.findByLabelText("Prompt"), { target: { value: "what is this?" } });
    for (let attempt = 0; attempt < 2; attempt++) fireEvent.click(within(composer()).getByRole("button", { name: "Send with image" }));
    await waitFor(() => expect(screen.getAllByRole("note").some((note) => note.textContent?.startsWith("Starting the workspace: images are uploaded straight to it"))).toBe(true));
    await waitFor(() => expect(activate).toHaveBeenCalledTimes(1));
    expect(activate).toHaveBeenCalledWith("wake");
    expect(enqueued).toEqual([]);
    expect((screen.getByLabelText("Prompt") as HTMLTextAreaElement).value).toBe("what is this?");
  });

  it("PRO-22: a view-only reader's images go nowhere and wake nothing", async () => {
    runtime.images = true;
    setCatalog(workspaceItem("ready", "participate"));
    await openConnected("participate");
    fireEvent.click(within(composer()).getByRole("button", { name: "Send with image" }));
    await act(async () => undefined);
    expect(runtime.methods("session.attach")).toEqual([]);
    expect(enqueued).toEqual([]);
    expect(activate).not.toHaveBeenCalled();
  });

  it("PRO-22: a runtime from before composer/2 offers no file list", async () => {
    await openConnected();
    expect(screen.queryByTestId("find-files")).toBeNull();
    expect(runtime.methods("session.files")).toEqual([]);
  });

  it("gates a view-only attachment and says why", async () => {
    setCatalog(workspaceItem("ready", "participate"));
    await openConnected("participate");
    expect(screen.getAllByRole("note").some((note) => note.textContent?.startsWith("View only"))).toBe(true);
    fireEvent.change(screen.getByLabelText("Prompt"), { target: { value: "try anyway" } });
    fireEvent.click(within(composer()).getByRole("button", { name: "Send" }));
    fireEvent.click(screen.getByRole("button", { name: "Use opus" }));
    await act(async () => undefined);
    expect(enqueued).toEqual([]);
    expect(runtime.methods("session.configure")).toEqual([]);
    expect((await screen.findByTestId("panel-read-only")).textContent).toMatch(/View only/);
    // The connection chip says only that it is live; the role chip says what this attachment may do.
    expect(screen.getByTestId("session-connection").textContent).toBe("Live");
    expect(screen.getAllByTestId("cloud-access-chip").map((chip) => chip.textContent)).toEqual(["View only"]);
    expect(guard.violations).toEqual([]);
  });
});

describe("the right panel of a cloud session", () => {
  it("reads Changes from the runtime's Git when Review is opened, switches repositories, and never calls a local path API", async () => {
    await openConnected();
    const picker = await screen.findByRole("combobox", { name: "Repository" });
    fireEvent.click(picker);
    const options = await screen.findAllByRole("option");
    expect(options.map((option) => option.textContent?.trim())).toEqual(["api", "web"]);
    fireEvent.click(options[0]!);
    // Review / Changes does not auto-open on cloud session connect.
    expect(screen.queryByTestId("panel-core-tab-changes")).toBeNull();
    // With no tab open the launcher is already shown and the header has no +.
    if (!screen.queryByTestId("right-panel-new-tab-hub")) fireEvent.click(screen.getByTestId("right-panel-new-tab"));
    fireEvent.click(screen.getByTestId("hub-open-changes"));
    await waitFor(() => expect(runtime.methods("git.status").some((frame) => (frame.params as { repo: string }).repo === "api")).toBe(true));
    expect(await screen.findByText("0 of 1 viewed")).toBeTruthy();
    expect(await screen.findByRole("button", { name: /login\.ts/ })).toBeTruthy();
    expect(runtime.methods("git.reviewRange").map((frame) => (frame.params as { repo: string }).repo)).toContain("api");

    fireEvent.click(screen.getByRole("combobox", { name: "Repository" }));
    fireEvent.click(await screen.findByRole("option", { name: "web" }));
    await waitFor(() => expect(runtime.methods("git.status").some((frame) => (frame.params as { repo: string }).repo === "web")).toBe(true));
    const reviewCalls = () => guard.calls.filter((call) => call.command === "review_comments").map((call) => call.args);
    await waitFor(() => expect(reviewCalls()).toContainEqual({ workspace: `cloud:${ORG}:${WS}|web`, action: { type: "list" } }));
    expect(reviewCalls()).toContainEqual({ workspace: `cloud:${ORG}:${WS}|api`, action: { type: "list" } });
    for (const args of reviewCalls()) {
      expect(["api", "web"].map((repo) => ({ workspace: `cloud:${ORG}:${WS}|${repo}`, action: { type: "list" } }))).toContainEqual(args);
    }
    expect(guard.violations).toEqual([]);
  });
});

describe("local path guard", () => {
  it("refuses a cloud path before it reaches a local command", async () => {
    await expect(api.workStatus("cloud://cloud:org-1:ws-1")).rejects.toBeInstanceOf(LocalPathLeakError);
    await expect(api.listSessions()).rejects.toThrow(/not a cloud API/);
    expect(guard.calls.map((call) => call.command)).toEqual(["list_sessions"]);
  });
});

// PRO-61 follow-ups: the header's chips.
describe("the session header's location and connection chips", () => {
  const click = (element: HTMLElement) => {
    fireEvent.pointerDown(element, { button: 0, pointerType: "mouse" });
    fireEvent.pointerUp(element, { button: 0, pointerType: "mouse" });
    fireEvent.click(element, { button: 0 });
  };

  it("hides legacy Run, Git and Share pills in the calm header by default, and renders them when showLegacyHeaderActions is enabled (#1289)", async () => {
    await openConnected();
    expect(screen.queryByTestId("cloud-run-menu-unavailable")).toBeNull();
    expect(screen.queryByTestId("cloud-git-button")).toBeNull();
    expect(screen.queryByTestId("cloud-share-button")).toBeNull();
    expect(screen.getByTestId("session-overview-menu-button")).toBeDefined();
    cleanup();

    await openConnected("manage", { showLegacyHeaderActions: true });
    const run = screen.getByTestId("cloud-run-menu-unavailable");
    expect(run.getAttribute("title")).toContain("Saved actions and previews run on this computer");
    expect((within(run).getByRole("button") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("cloud-git-button")).toBeDefined();
    fireEvent.click(screen.getByTestId("cloud-share-button"));
    expect(await screen.findByTestId("cloud-share-dialog")).toBeDefined();
  });

  it("the location chip holds the workspace's Stop, Archive and Delete", async () => {
    await openConnected();
    click(screen.getByTestId("session-location"));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getAllByRole("menuitem").map((entry) => entry.textContent?.trim())).toEqual(["Sign in to Antigravity…", "Stop", "Archive… (stops compute, deleted after 30 days)", "Delete…", "Local mirror…", "Ports and previews"]);
  });

  // PRO-38: the organization's diagnostics, from where the session runs.
  // A member (the role every other test here has) is not offered it: the
  // menu above has no diagnostics.
  it("the location chip opens cloud diagnostics for an administrator of the session's organization", async () => {
    mocks.role = "admin";
    guard.handlers.cloud_diagnostics = () => ({
      v: 1,
      organizationId: "org-1",
      generatedAt: 2,
      window: { from: 1, to: 2, maxOperations: 200, truncated: false },
      retention: null,
      stageTimings: { create: null, resume: null },
      operations: [],
      workspaces: [],
      closeReasons: [],
    });
    guard.handlers.cloud_connection_diagnostics = () => [];
    await openConnected();
    click(screen.getByTestId("session-location"));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getAllByRole("menuitem").map((entry) => entry.textContent?.trim())).toEqual(["Sign in to Antigravity…", "Stop", "Archive… (stops compute, deleted after 30 days)", "Delete…", "Local mirror…", "Ports and previews", "Cloud diagnostics…"]);
    fireEvent.click(within(menu).getByRole("menuitem", { name: /Cloud diagnostics/ }));
    const dialog = await screen.findByTestId("cloud-diagnostics-dialog");
    expect(within(dialog).getByText("Cloud diagnostics · Acme")).toBeTruthy();
    await waitFor(() => expect(guard.calls.some((call) => call.command === "cloud_diagnostics" && call.args.windowDays === 7)).toBe(true));
    expect(await within(dialog).findByText("No cloud operations in this window.")).toBeTruthy();
    expect(guard.violations).toEqual([]);
  });

  it("the location chip offers Resume on a stopped workspace", async () => {
    setCatalog(workspaceItem("suspended"));
    render(wrap(<CloudHarness />));
    await waitFor(() => expect(mocks.workspaceConnection).toHaveBeenCalled());
    await act(async () => runtime.emit({ state: "suspended" }));
    click(screen.getByTestId("session-location"));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getAllByRole("menuitem")[0].textContent?.trim()).toBe("Resume");
  });

  it("never reads Live for a stopped workspace, even over a connection that still reads connected", async () => {
    setCatalog(workspaceItem("suspended"));
    runtime.tabs = [tabInfo()];
    render(wrap(<CloudHarness />));
    await waitFor(() => expect(mocks.workspaceConnection).toHaveBeenCalled());
    await act(async () => runtime.connect("manage"));
    expect(screen.getByTestId("session-connection").textContent).toBe("Stopped");
    expect(activate).not.toHaveBeenCalled();
  });

  it("says a workspace someone else is waking is starting, everywhere the header says so, and offers no second start", async () => {
    const waking = { ...workspaceItem("suspended"), latestOperation: { id: "op", type: "create", action: "resume", state: "running", stage: "connecting-relay", createdAt: Date.now() - 252_000 } } as unknown as CloudWorkspaceListItem;
    setCatalog(waking);
    const view = render(wrap(<CloudHarness />));
    await waitFor(() => expect(mocks.workspaceConnection).toHaveBeenCalled());
    await act(async () => runtime.emit({ state: "suspended" }));
    expect(screen.getByTestId("session-connection").textContent).toBe("Starting…");
    const page = view.container.textContent!;
    expect(page).toMatch(/Starting workspace…4m 1\ds/);
    expect(page).toContain("The machine is on. Waiting for TerminalX on it to connect. This is taking longer than usual.");
    expect(screen.getByTestId("cloud-panel-offline").textContent).toContain("The workspace is starting. Changes, Files and Git appear once it runs.");
    expect(page).not.toMatch(/stopped/i);
    expect(screen.queryByRole("button", { name: "Start workspace" })).toBeNull();
    // Four minutes in, it may be stuck: there is a way on.
    guard.handlers.cloud_workspace_resume = () => { throw { code: "cloud_workspace_operation_in_progress" }; };
    await act(async () => fireEvent.click(screen.getAllByRole("button", { name: "Try again" })[0]));
    expect(guard.calls.filter((call) => call.command === "cloud_workspace_resume")).toHaveLength(1);
    expect(view.container.textContent).not.toContain("Another action on this workspace");
    // Stopped for good: it says so again, and can be started.
    setCatalog(workspaceItem("suspended"));
    view.rerender(wrap(<CloudHarness />));
    expect(view.container.textContent).toContain("Workspace stopped");
    expect(screen.getByRole("button", { name: "Start workspace" })).toBeTruthy();
  });

  it("offers the start again when the resume it woke for failed", async () => {
    setCatalog(workspaceItem("suspended"));
    const view = render(wrap(<CloudHarness />));
    await waitFor(() => expect(mocks.workspaceConnection).toHaveBeenCalled());
    await act(async () => runtime.emit({ state: "suspended" }));
    // This window woke it: on its way, whatever the list still says.
    const { wakeCloudConnection } = await import("@/lib/cloudConnections");
    await act(async () => { (await wakeCloudConnection({ orgId: ORG, workspaceId: WS })).release(); });
    await act(async () => runtime.emit({ state: "suspended" }));
    expect(view.container.textContent).toContain("Starting workspace…");
    setCatalog({ ...workspaceItem("suspended"), latestOperation: { id: "op", type: "create", action: "resume", state: "failed", stage: "connecting-relay", createdAt: Date.now() } } as unknown as CloudWorkspaceListItem);
    view.rerender(wrap(<CloudHarness />));
    expect(view.container.textContent).not.toContain("Starting workspace…");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    // The header with it: it said Resuming for as long as the page stayed open.
    await waitFor(() => expect(screen.getByTestId("session-connection").textContent).toBe("Stopped"));
  });

  it("goes Resuming, then Connecting, then Live while it wakes, never back", async () => {
    setCatalog(workspaceItem("suspended"));
    cache["t-1"] = { tab: tabInfo(), events: [], cursor: null, checkpoint: null, unread: false, completed: false, updatedAt: 1 };
    render(wrap(<CloudHarness />));
    await waitFor(() => expect(mocks.workspaceConnection).toHaveBeenCalled());
    await act(async () => runtime.emit({ state: "suspended" }));
    expect(screen.getByTestId("session-connection").textContent).toBe("Stopped");
    fireEvent.change(await screen.findByLabelText("Prompt"), { target: { value: "wake up" } });
    fireEvent.click(within(composer()).getByRole("button", { name: "Send" }));
    await waitFor(() => expect(activate).toHaveBeenCalledWith("wake"));
    const seen: string[] = [];
    const step = async (state: WorkspaceConnectionState) => {
      await act(async () => runtime.emit(state));
      seen.push(screen.getByTestId("session-connection").textContent ?? "");
    };
    await step({ state: "waitingForRuntime" });
    await step({ state: "connecting", attempt: 1 });
    await step({ state: "waitingForRuntime" });
    await step({ state: "connecting", attempt: 2 });
    runtime.tabs = [tabInfo()];
    await act(async () => runtime.connect("manage"));
    seen.push(screen.getByTestId("session-connection").textContent ?? "");
    expect(seen).toEqual(["Resuming…", "Connecting…", "Connecting…", "Connecting…", "Live"]);
  });

  it("#1291: a message to a stopped workspace is a Queued card at once, its line follows the wake, and it becomes the delivered message once", async () => {
    setCatalog(workspaceItem("suspended"));
    cache["t-1"] = { tab: tabInfo(), events: [ev({ type: "user_message", text: "earlier question", queued: false })], cursor: null, checkpoint: null, unread: false, completed: false, updatedAt: 1 };
    render(wrap(<CloudHarness />));
    await waitFor(() => expect(mocks.workspaceConnection).toHaveBeenCalled());
    await act(async () => runtime.emit({ state: "suspended" }));
    expect(await screen.findByText("earlier question")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Prompt"), { target: { value: "wake up and fix it" } });
    fireEvent.click(within(composer()).getByRole("button", { name: "Send" }));
    const card = await screen.findByTestId("sending-message");
    expect(card.textContent).toContain("wake up and fix it");
    expect(card.textContent).not.toContain("Queued");
    const line = () => within(screen.getByTestId("sending-message")).getByTestId("queued-status").textContent;
    await waitFor(() => expect(line()).toBe("Resuming the workspace…"));
    // Never also a row above the transcript.
    expect(screen.queryByTestId("cloud-agent-outbox")).toBeNull();
    await act(async () => runtime.emit({ state: "connecting", attempt: 1 }));
    expect(line()).toBe("Connecting…");
    runtime.tabs = [tabInfo()];
    await act(async () => runtime.connect("manage"));
    expect(line()).toBe("Delivering to the agent…");
    // The agent takes it: the pending bubble goes and the message is drawn once, by the conversation.
    await act(async () => runtime.stream(ev({ type: "user_message", text: "wake up and fix it", queued: false })));
    await waitFor(() => expect(screen.queryByTestId("sending-message")).toBeNull());
    expect(screen.getAllByText("wake up and fix it")).toHaveLength(1);
  });

  it("#1341: a stopped tab's queued card waits for its checkpoint, so an older identical prompt there is not taken for its delivery", async () => {
    setCatalog(workspaceItem("suspended"));
    // Saved history of the same words, from an earlier turn; this desktop has none of it cached yet.
    const older = [ev({ type: "user_message", text: "run the tests", queued: false }), ev({ type: "assistant_text", text: "all green" })];
    const lastSeq = older.at(-1)!.seq;
    cache["t-1"] = { tab: tabInfo({ lastSeq }), events: [], cursor: null, checkpoint: null, unread: false, completed: false, updatedAt: 1 };
    outbox = [{ clientCommandId: "cmd-1341", tabId: "t-1", kind: "send", text: "run the tests", requestId: null, state: "queued", wake: "queued", createdAt: 1, updatedAt: 1 }];
    let deliver!: (checkpoint: unknown) => void;
    const delayed = new Promise((resolve) => (deliver = resolve));
    let reads = 0;
    guard.handlers.cloud_agent_checkpoint = () => (++reads === 1 ? delayed : null);
    render(wrap(<CloudHarness />));
    await waitFor(() => expect(mocks.workspaceConnection).toHaveBeenCalled());
    await act(async () => runtime.emit({ state: "suspended" }));
    const card = await screen.findByTestId("sending-message");
    expect(card.textContent).toContain("run the tests");
    await waitFor(() => expect(reads).toBeGreaterThan(0));

    // The checkpoint comes in late, with the earlier prompt of the same words.
    await act(async () =>
      deliver({
        epoch: 1,
        version: 1,
        projection: { v: 1, tabId: "t-1", sessionId: "s-1", title: "Fix login", harness: "claude", model: "", effort: null, permissionMode: "bypassPermissions", status: "idle", process: "running", followUps: [], events: older, truncated: false, updatedAt: 2 },
      }),
    );
    expect(await screen.findByText("all green")).toBeTruthy();
    // The older prompt is history, not this message arriving: the pending bubble stays.
    expect(screen.getByTestId("sending-message").textContent).toContain("run the tests");

    // Genuine delivery once the workspace is back: the pending bubble goes, and the new prompt is drawn once more than before.
    runtime.tabs = [tabInfo({ lastSeq })];
    runtime.events = older;
    await act(async () => runtime.connect("manage"));
    expect(screen.getByTestId("sending-message").textContent).toContain("run the tests");
    await act(async () => runtime.stream(ev({ type: "user_message", text: "run the tests", queued: false })));
    await waitFor(() => expect(screen.queryByTestId("sending-message")).toBeNull());
    expect(screen.getAllByText("run the tests")).toHaveLength(2);
  });

  it("says Connecting…, not Starting, while it attaches to a workspace that is already running", async () => {
    // A member opens a session someone else has live: nothing is starting.
    setCatalog(workspaceItem("ready", "participate"));
    render(wrap(<CloudHarness />));
    await waitFor(() => expect(mocks.workspaceConnection).toHaveBeenCalled());
    const chip = () => screen.getByTestId("session-connection").textContent;
    await act(async () => runtime.emit({ state: "opening" }));
    expect(chip()).toBe("Connecting…");
    await act(async () => runtime.emit({ state: "waitingForRuntime" }));
    expect(chip()).toBe("Connecting…");
    await act(async () => runtime.emit({ state: "connecting", attempt: 1 }));
    expect(chip()).toBe("Connecting…");
    runtime.tabs = [tabInfo()];
    await act(async () => runtime.connect("participate"));
    expect(chip()).toBe("Live");
    expect(activate).not.toHaveBeenCalled();
  });

  describe("Phase 2 in-session start progress", () => {
    const feature = "cloud.workspaces.start-progress.v1";
    const starting = (phase: string = "booting", authority: "manage" | "participate" = "manage") => {
      const item = workspaceItem("provisioning", authority);
      item.workspace.launch = {
        launchId: "launch-1", phase, state: "pending", sessionId: "s-1", tabId: null, agent: "claude",
        hasPrompt: true, workBranch: "tx/login-fix", model: null, effort: null, mode: null, category: null,
        timings: { requestedAt: 1000, bootingAt: 4000, authenticatingAt: null, syncingAt: null, startingAgentAt: null, runningAt: null, failedAt: null },
      };
      item.latestOperation = {
        id: "op-1", workspaceId: WS, action: null, type: "create", state: "running",
        stage: "bootstrapping", cancelable: true, createdAt: 1000, updatedAt: 4000,
        lastProviderContactAt: null, nextAttemptAt: null, retryReason: null, errorCode: null, progress: null, events: null,
      };
      return item;
    };

    it("keeps the old session and panel when held, including when another org is ready", async () => {
      mocks.readiness = { "other-org": [feature] };
      setCatalog(starting());
      render(wrap(<CloudHarness />));
      await waitFor(() => expect(mocks.workspaceConnection).toHaveBeenCalled());
      await act(async () => runtime.emit({ state: "waitingForRuntime" }));
      expect(screen.getByTestId("cloud-session-loading").textContent).toBe("Loading the session…");
      expect(screen.getByTestId("cloud-panel-offline").textContent).toContain("Changes, Files and Git appear once the workspace is connected.");
      expect(screen.queryByTestId("cloud-start-progress")).toBeNull();
      expect(screen.queryByTestId("cloud-start-log")).toBeNull();
      expect(guard.calls.some(({ command }) => command.startsWith("cloud_workspace_operation") || command === "cloud_workspace_start_progress")).toBe(false);
    });

    it("tracks lifecycle phases when timing is unavailable and returns to live chat when the launch completes", async () => {
      mocks.readiness = { [ORG]: [feature] };
      const item = starting("allocating", "participate");
      setCatalog(item);
      const view = render(wrap(<CloudHarness />));
      await waitFor(() => expect(mocks.workspaceConnection).toHaveBeenCalled());
      await act(async () => runtime.emit({ state: "waitingForRuntime" }));
      const card = screen.getByTestId("cloud-start-progress");
      expect(card.querySelector('[aria-current="step"]')?.textContent).toContain("Allocate the cloud machine");
      expect(screen.getByText("Nothing to show yet")).toBeTruthy();
      expect(screen.getByText("Waiting for the workspace runtime…")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
      expect(card.textContent).not.toContain("setup script");
      expect(screen.queryByTestId("composer")).toBeNull();
      const launch = item.workspace.launch!;
      const transitions = [
        ["booting", "Start the machine", "bootingAt", 4000, "00:00:03"],
        ["authenticating-runtime", "Connect the runtime", "authenticatingAt", 9000, "00:00:05"],
        ["syncing-repository", "Sync the repositories", "syncingAt", 11000, "00:00:02"],
        ["starting-agent", "Start the agent and send your first message", "startingAgentAt", 17000, "00:00:06"],
      ] as const;
      const timings = { ...launch.timings };
      for (const [index, [phase, label, timing, at, duration]] of transitions.entries()) {
        timings[timing] = at;
        setCatalog({ ...item, workspace: { ...item.workspace, launch: { ...launch, phase, timings: { ...timings } } } });
        view.rerender(wrap(<CloudHarness />));
        expect(card.querySelector('[aria-current="step"]')?.textContent).toContain(label);
        const completed = card.querySelectorAll<HTMLElement>('[data-state="done"]');
        expect(completed).toHaveLength(index + 1);
        expect(within(completed[index]).getByText(duration, { exact: true })).toBeTruthy();
      }
      expect(within(card).getByTestId("cloud-start-total-timer").textContent).toMatch(/^\d{2,}:\d{2}:\d{2}$/);
      await act(async () => runtime.connect("participate"));
      expect(screen.getByTestId("cloud-start-panel")).toBeTruthy();
      expect(screen.queryByTestId("composer")).toBeNull();
      setCatalog({
        ...item,
        workspace: { ...item.workspace, state: "ready", launch: { ...item.workspace.launch!, phase: "running", state: "started", sessionId: "s-1" } },
        latestOperation: { ...item.latestOperation!, state: "succeeded", cancelable: false },
      });
      view.rerender(wrap(<CloudHarness />));
      await screen.findByTestId("composer");
      expect(screen.queryByTestId("cloud-start-progress")).toBeNull();
      expect(screen.queryByTestId("cloud-start-panel")).toBeNull();
    });

    it("shows recorded durations and member-safe milestones for the active create only", async () => {
      mocks.readiness = { [ORG]: [feature] };
      setCatalog(starting("booting", "participate"));
      guard.handlers.cloud_workspace_start_progress = () => ({
        organizationId: ORG, workspaceId: WS, operation: { id: "op-1" },
        steps: [
          { key: "preflight", startedAt: 1000, finishedAt: 4000, durationMs: 3000 },
          { key: "runtime-installation", startedAt: 5000, finishedAt: null, durationMs: null },
        ],
        events: [
          { id: "event-1", state: "running", stage: "bootstrapping", milestone: "credentials-ready", occurredAt: 5000 },
          { id: "event-2", state: "running", stage: "bootstrapping", milestone: "unexpected diagnostic text", occurredAt: 5001 },
        ],
      });
      render(wrap(<CloudHarness />));
      const card = screen.getByTestId("cloud-start-progress");
      expect(await within(card).findByText("00:00:03", { exact: true })).toBeTruthy();
      expect(card.querySelector('[aria-current="step"]')?.textContent).toContain("Install the workspace runtime");
      const dock = screen.getByTestId("cloud-start-log");
      expect(within(dock).getByText("Workspace credentials ready", { exact: false })).toBeTruthy();
      expect(dock.textContent).not.toContain("unexpected diagnostic text");
      expect(guard.calls.filter(({ command }) => command === "cloud_workspace_start_progress")).toEqual([
        { command: "cloud_workspace_start_progress", args: { orgId: ORG, workspaceId: WS, operationId: "op-1" } },
      ]);
    });

    it("shows an unpublished launch only for its explicit draft workspace", async () => {
      mocks.readiness = { [ORG]: [feature] };
      const item = starting("booting", "participate");
      const launch = { ...item.workspace.launch!, sessionId: null };
      setCatalog({ ...item, workspace: { ...item.workspace, launch } });

      function Draft({ workspaceId }: { workspaceId: string }) {
        const start = useCloudStart(undefined, { orgId: ORG, workspaceId });
        return start ? <CloudStartSession start={start} /> : null;
      }

      const view = render(wrap(<><CloudHarness /><Draft workspaceId="another-workspace" /></>));
      expect(screen.getByTestId("cloud-session-loading")).toBeTruthy();
      expect(screen.queryByTestId("cloud-start-progress")).toBeNull();
      view.rerender(wrap(<><CloudHarness /><Draft workspaceId={WS} /></>));
      expect(screen.getByTestId("cloud-session-loading")).toBeTruthy();
      expect(screen.getByTestId("cloud-start-progress").textContent).toContain("Start the machine");
      setCatalog({ ...item, workspace: { ...item.workspace, launch: { ...launch, sessionId: "another-session" } } });
      view.rerender(wrap(<><CloudHarness /><Draft workspaceId={WS} /></>));
      expect(screen.queryByTestId("cloud-start-progress")).toBeNull();
    });

    it("waits for confirmed cancellation and keeps raw operation logs off the member's dock", async () => {
      mocks.readiness = { [ORG]: [feature] };
      mocks.memberWorkspaces = true;
      const item = starting();
      const snapshot = (state: "cancel-requested" | "canceled") => ({
        workspace: { ...item.workspace, launch: { ...item.workspace.launch!, phase: "canceled" } },
        operation: { ...item.latestOperation!, state, cancelable: false, logs: [{ content: "Manager output", source: "fixture", occurredAt: 5000 }] },
      });
      guard.handlers.cloud_workspace_operation_cancel = () => snapshot("cancel-requested");
      let confirmCancel = (_: ReturnType<typeof snapshot>) => {};
      guard.handlers.cloud_workspace_operation = () => new Promise((resolve) => { confirmCancel = resolve; });
      setCatalog(item);
      render(wrap(<CloudHarness />));
      fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(guard.calls).toContainEqual({ command: "cloud_workspace_operation", args: { operationId: "op-1", orgId: null } }));
      expect(guard.calls).toContainEqual({ command: "cloud_workspace_operation_cancel", args: { operationId: "op-1", orgId: null } });
      expect(screen.getByText("Waiting for the workspace to finish canceling.")).toBeTruthy();
      expect(screen.queryByText(/The compute was released/)).toBeNull();
      expect(screen.queryByText("Manager output")).toBeNull();
      await act(async () => confirmCancel(snapshot("canceled")));
      expect(screen.getByText("The compute was released. The first message was not sent.")).toBeTruthy();
    });

    it("updates the log from the supported operation endpoint and hides it when readiness is removed", async () => {
      mocks.role = "owner";
      mocks.readiness = { [ORG]: [feature] };
      const item = starting();
      guard.handlers.cloud_workspace_operation = () => ({
        workspace: item.workspace,
        operation: { ...item.latestOperation, logs: [{ source: "runtime", content: "Runtime installing", occurredAt: 4000 }] },
      });
      setCatalog(item);
      const view = render(wrap(<CloudHarness />));
      expect(await within(screen.getByTestId("cloud-start-log")).findByText(/Runtime installing/)).toBeTruthy();
      mocks.readiness = {};
      view.rerender(wrap(<CloudHarness />));
      expect(screen.queryByText(/Runtime installing/)).toBeNull();
      expect(screen.getByTestId("cloud-session-loading")).toBeTruthy();
    });
  });

  it("says Starting only while the workspace is being provisioned or resumed", async () => {
    setCatalog(workspaceItem("provisioning"));
    render(wrap(<CloudHarness />));
    await waitFor(() => expect(mocks.workspaceConnection).toHaveBeenCalled());
    await act(async () => runtime.emit({ state: "waitingForRuntime" }));
    expect(screen.getByTestId("session-connection").textContent).toBe("Starting…");
    expect(cloudConnectionChip({ state: "waitingForRuntime" }, "ready").label).toBe("Connecting…");
    expect(cloudConnectionChip({ state: "waitingForRuntime" }, null).label).toBe("Connecting…");
    // Stopped by the list and nothing resumes it: the transport is still finding out. Nothing is starting.
    expect(cloudConnectionChip({ state: "waitingForRuntime" }, "suspended").label).toBe("Stopped");
    expect(cloudConnectionChip({ state: "waitingForRuntime" }, "suspended", { starting: true }).label).toBe("Starting…");
    expect(cloudConnectionChip({ state: "waitingForRuntime" }, "ready", { starting: true }).label).toBe("Starting…");
    const resuming = { ...workspaceItem("suspended"), latestOperation: { state: "running", action: "resume" } } as CloudWorkspaceListItem;
    const stopping = { ...workspaceItem("ready"), latestOperation: { state: "running", action: "suspend" } } as CloudWorkspaceListItem;
    expect(workspaceStarting(resuming)).toBe(true);
    expect(workspaceStarting(stopping)).toBe(false);
    expect(workspaceStarting(workspaceItem("ready"))).toBe(false);
    expect(workspaceStarting(null)).toBe(false);
  });

  // #1288: the relay turns dials away while the runtime boots; the header never steps back for it.
  it("moves only forward while the machine comes up: Starting…, Connecting…, Live, and Reconnecting… only after a live connection was lost", async () => {
    setCatalog(workspaceItem("provisioning"));
    render(wrap(<CloudHarness />));
    await waitFor(() => expect(mocks.workspaceConnection).toHaveBeenCalled());
    const chip = () => screen.getByTestId("session-connection").textContent;
    const seen: string[] = [];
    const step = async (state: WorkspaceConnectionState) => {
      await act(async () => runtime.emit(state));
      if (seen.at(-1) !== chip()) seen.push(chip()!);
    };
    // A cold start as the supervisor reports it: waits, a dial the relay turns away (4100, then 4101), and up.
    for (const state of [
      { state: "opening" },
      { state: "waitingForRuntime" },
      { state: "connecting", attempt: 1 },
      { state: "waitingForRuntime" },
      { state: "opening" },
      { state: "connecting", attempt: 2 },
      { state: "waitingForRuntime" },
      { state: "connecting", attempt: 3 },
    ] as WorkspaceConnectionState[]) await step(state);
    await act(async () => runtime.connect("manage"));
    seen.push(chip()!);
    expect(seen).toEqual(["Starting…", "Connecting…", "Live"]);
    // A connection that was up and is lost does read Reconnecting….
    await step({ state: "reconnecting", attempt: 1, reason: "relay gone", retryInMs: 250 });
    expect(chip()).toBe("Reconnecting…");

    const options = { starting: true };
    expect(cloudConnectionChip({ state: "opening" }, "provisioning", options).label).toBe("Starting…");
    expect(cloudConnectionChip({ state: "connecting", attempt: 1 }, "provisioning", options).label).toBe("Connecting…");
    expect(cloudConnectionChip({ state: "waitingForRuntime" }, "provisioning", { ...options, wakeFloor: 1 }).label).toBe("Connecting…");
    expect(cloudConnectionChip({ state: "opening" }, "suspended", { ...options, wakeFloor: 1 }).label).toBe("Connecting…");
    expect(cloudConnectionChip({ state: "reconnecting", attempt: 1, reason: "x", retryInMs: 1 }, "provisioning", options).label).toBe("Reconnecting…");
  });

  it("ends every in-progress label in an ellipsis, and no settled one (Resuming… like Stopping…, Connecting… and Reconnecting…)", () => {
    const states = ["idle", "opening", "connecting", "reconnecting", "waitingForRuntime", "connected", "suspended", "stopped", "updateRequired"];
    const flags = [false, true];
    const seen = new Map<string, string>();
    for (const state of states) {
      for (const workspaceState of [null, "provisioning", "ready", "suspended", "archived", "attention-required"]) {
        for (const woke of flags) for (const starting of flags) for (const stopping of flags) for (const reattaching of flags) for (const wakeFloor of [0, 1]) {
          const chip = cloudConnectionChip({ state } as WorkspaceConnectionState, workspaceState, { woke, starting, stopping, reattaching, wakeFloor });
          seen.set(chip.label, chip.tone);
        }
      }
    }
    const pending = [...seen].filter(([, tone]) => tone === "pending").map(([label]) => label).sort();
    expect(pending).toEqual([...IN_PROGRESS_LABELS].sort());
    expect(pending).toEqual(["Connecting…", "Reconnecting…", "Resuming…", "Starting…", "Stopping…"]);
    for (const [label, tone] of seen) expect([label, label.endsWith("…")]).toEqual([label, tone === "pending"]);
  });

  // #1582: the machine was deleted at the provider and the resume failed. Nothing in the session spins.
  it("shows a workspace that needs attention as unavailable, with the reason: the chip, the queued card and a refused stop; never Connecting…", async () => {
    setCatalog(workspaceItem("attention-required"));
    cache["t-1"] = { tab: tabInfo(), events: [ev({ type: "user_message", text: "earlier question", queued: false })], cursor: null, checkpoint: null, unread: false, completed: false, updatedAt: 1 };
    outbox = [
      { clientCommandId: "cmd-stuck", tabId: "t-1", kind: "send", text: "fix the login page", requestId: null, state: "queued", wake: "queued", createdAt: 1, updatedAt: 1 },
      { clientCommandId: "cmd-stop", tabId: "t-1", kind: "stop", text: null, requestId: null, state: "rejected", category: "cloud_workspace_agent_command_not_runnable", createdAt: 2, updatedAt: 2 },
    ];
    const cancelled: string[] = [];
    guard.handlers.cloud_agent_cancel = ({ clientCommandId }) => {
      cancelled.push(String(clientCommandId));
      outbox = outbox.map((entry) => (entry.clientCommandId === clientCommandId ? { ...entry, state: "cancelled", category: "cancelled-by-user" } : entry));
      return outbox.find((entry) => entry.clientCommandId === clientCommandId);
    };
    render(wrap(<CloudHarness />));
    await waitFor(() => expect(mocks.workspaceConnection).toHaveBeenCalled());
    expect(await screen.findByText("earlier question")).toBeTruthy();
    const chip = () => screen.getByTestId("session-connection");
    // Whatever the transport says on its way to finding out, and once it parked: Unavailable, settled.
    for (const state of [
      { state: "opening" },
      { state: "reconnecting", attempt: 3, reason: "cloud_workspace_unavailable", retryInMs: 2_000 },
      { state: "connecting", attempt: 1 },
      { state: "unavailable", reason: "attention-required" },
    ] as WorkspaceConnectionState[]) {
      await act(async () => runtime.emit(state));
      expect(chip().textContent).toBe("Unavailable");
    }
    expect(chip().getAttribute("title")).toBe("The workspace needs attention. Open it to inspect its runtime and provider state.");

    // The queued prompt says it will not be delivered, spins nothing, and can be removed.
    const card = await screen.findByTestId("queued-message");
    const status = within(card).getByTestId("queued-status");
    expect(status.textContent).toMatch(/^Won't be delivered: the workspace can't be reached/);
    expect(card.textContent).not.toContain("Connecting…");
    expect(card.querySelector(".animate-spin")).toBeNull();
    // The refused stop reads as a sentence, its code kept for diagnostics only.
    const stop = screen.getByTestId("cloud-agent-command");
    expect(stop.textContent).toBe("Stop:Not delivered: the workspace can't take commands while it needs attention or isn't running");
    expect(stop.getAttribute("data-category")).toBe("cloud_workspace_agent_command_not_runnable");

    fireEvent.click(within(card).getByTestId("queued-remove"));
    await waitFor(() => expect(screen.queryByTestId("queued-message")).toBeNull());
    expect(cancelled).toEqual(["cmd-stuck"]);
    // Removing never wakes anything.
    expect(activate).not.toHaveBeenCalledWith("wake");
  });

  // #1582 review: repaired into stopped. The list decides now, the connection opens again, and a send would wake it.
  it("follows a workspace repaired from needing attention into stopped: Stopped, the prompt waits for a wake, and the connection opens again", async () => {
    setCatalog(workspaceItem("attention-required"));
    cache["t-1"] = { tab: tabInfo(), events: [ev({ type: "user_message", text: "earlier question", queued: false })], cursor: null, checkpoint: null, unread: false, completed: false, updatedAt: 1 };
    outbox = [{ clientCommandId: "cmd-later", tabId: "t-1", kind: "send", text: "fix the login page", requestId: null, state: "queued", wake: "queued", createdAt: 1, updatedAt: 1 }];
    const view = render(wrap(<CloudHarness />));
    await waitFor(() => expect(mocks.workspaceConnection).toHaveBeenCalled());
    await act(async () => runtime.emit({ state: "unavailable", reason: "attention-required" }));
    const chip = () => screen.getByTestId("session-connection");
    expect(chip().textContent).toBe("Unavailable");
    expect(within(await screen.findByTestId("queued-message")).getByTestId("queued-status").textContent).toMatch(/^Won't be delivered/);

    // An owner repaired it, and it is stopped now: a list asked for after the park says so.
    const before = activate.mock.calls.length;
    const requestedAt = Date.now() + 1_000;
    mocks.catalog.orgs = { [ORG]: { orgId: ORG, workspaces: [workspaceItem("suspended")], repositories: null, repositoriesAt: null, quota: null, fetchedAt: requestedAt, requestedAt, source: "live", error: null } };
    view.rerender(wrap(<CloudHarness />));
    await waitFor(() => expect(activate.mock.calls.slice(before)).toEqual([["connect"]]));
    expect(activate).not.toHaveBeenCalledWith("wake");
    // Even before the transport has opened again, the list's state is what the session shows.
    expect(chip().textContent).toBe("Stopped");
    const status = within(screen.getByTestId("sending-message")).getByTestId("queued-status");
    expect(status.textContent).not.toMatch(/Won't be delivered/);
    expect(screen.queryByTestId("queued-remove")).toBeNull();
    await act(async () => runtime.emit({ state: "suspended" }));
    expect(chip().textContent).toBe("Stopped");
  });

  it("never reads a workspace that needs attention, was deleted or cannot be reached as on its way", () => {
    const states = ["idle", "opening", "connecting", "reconnecting", "waitingForRuntime", "suspended", "unavailable", "updateRequired", "stopped"];
    for (const state of states) {
      for (const workspaceState of ["attention-required", "destroyed", null]) {
        if (workspaceState === null && state !== "unavailable") continue;
        for (const woke of [false, true]) for (const starting of [false, true]) for (const reattaching of [false, true]) {
          const chip = cloudConnectionChip({ state, reason: "attention-required" } as WorkspaceConnectionState, workspaceState, { woke, starting, reattaching, wakeFloor: 1 });
          if (state === "updateRequired") expect(chip.label).toBe("Update required");
          else expect([state, workspaceState, chip]).toEqual([state, workspaceState, { label: "Unavailable", tone: "offline" }]);
        }
      }
    }
    // A live connection is the transport's own word, whatever an older list says.
    const live: WorkspaceConnectionState = { state: "connected", runtimeGeneration: 1, runtimeVersion: "test", capabilities: [], authority: "manage" };
    expect(cloudConnectionChip(live, "attention-required").label).toBe("Live");
  });

  it("says Stopping… while a stop runs, whoever asked, then Stopped: never Starting or Live", async () => {
    const stoppingItem = { ...workspaceItem("ready"), latestOperation: { state: "running", action: "suspend" } } as CloudWorkspaceListItem;
    setCatalog(stoppingItem);
    runtime.tabs = [tabInfo()];
    const view = render(wrap(<CloudHarness />));
    await waitFor(() => expect(mocks.workspaceConnection).toHaveBeenCalled());
    const chip = () => screen.getByTestId("session-connection").textContent;
    // Still connected to the runtime that is going down.
    await act(async () => runtime.connect("manage"));
    expect(chip()).toBe("Stopping…");
    for (const state of [{ state: "reconnecting", attempt: 1, reason: "4100 runtime gone", retryInMs: 250 }, { state: "opening" }, { state: "waitingForRuntime" }, { state: "connecting", attempt: 2 }] as WorkspaceConnectionState[]) {
      await act(async () => runtime.emit(state));
      expect(chip()).toBe("Stopping…");
    }
    // The stop finished before the transport found out.
    await act(async () => {
      setCatalog(workspaceItem("suspended"));
      view.rerender(wrap(<CloudHarness />));
    });
    expect(chip()).toBe("Stopped");
    await act(async () => runtime.emit({ state: "suspended" }));
    expect(chip()).toBe("Stopped");
    expect(activate).not.toHaveBeenCalled();

    // The chip itself: a stop wins over a wake this desktop asked for earlier, and over a live transport.
    const live: WorkspaceConnectionState = { state: "connected", runtimeGeneration: 1, runtimeVersion: "1", capabilities: [], authority: "manage" };
    expect(cloudConnectionChip(live, "ready", { stopping: true })).toEqual({ label: "Stopping…", tone: "pending" });
    expect(cloudConnectionChip({ state: "waitingForRuntime" }, "ready", { stopping: true, woke: true }).label).toBe("Stopping…");
    expect(cloudConnectionChip({ state: "waitingForRuntime" }, "suspended", { stopping: true }).label).toBe("Stopping…");
    expect(cloudConnectionChip(live, "ready").label).toBe("Live");
    // Attaching again after the workspace came back: Reconnecting… until the transport is up, then Live.
    expect(cloudConnectionChip({ state: "idle" }, "ready", { reattaching: true }).label).toBe("Reconnecting…");
    expect(cloudConnectionChip({ state: "opening" }, "ready", { reattaching: true }).label).toBe("Reconnecting…");
    expect(cloudConnectionChip({ state: "suspended" }, "ready", { reattaching: true }).label).toBe("Reconnecting…");
    expect(cloudConnectionChip(live, "ready", { reattaching: true }).label).toBe("Live");
    expect(cloudConnectionChip({ state: "idle" }, "ready").label).toBe("Not connected");
    expect(workspaceStarting(stoppingItem)).toBe(false);
  });
});

// Found in a live two-user test: Alice (the owner) has the session open and
// stops the workspace; Bob sends a message, the mailbox wakes it, and a new
// runtime generation comes up. Alice's pane stayed on the old client: the chip
// read "Live" (from the list), nothing arrived, and "Take the wheel" failed
// with "RPC transport unavailable: lease.acquire" until she restarted the app.
describe("an open session whose workspace stops and is woken by someone else", () => {
  const ALICE = { userId: "u-me", role: "manager", canApprove: true };
  const target = { kind: "cloud", organizationId: ORG, workspaceId: WS };
  const chip = () => screen.getByTestId("session-connection").textContent;
  /** The workspace list as it was asked for at `requestedAt`. */
  const listed = (state: CloudWorkspaceListItem["workspace"]["state"], requestedAt: number, action: "suspend" | "resume" | null = null) => {
    const item = workspaceItem(state, "manage");
    item.workspace.accessMode = "organization";
    item.workspace.you = { role: "manager", canApprove: true };
    item.workspace.sharedWith = 2;
    if (action) item.latestOperation = { state: "running", action } as CloudWorkspaceListItem["latestOperation"];
    mocks.catalog.orgs = { [ORG]: { orgId: ORG, workspaces: [item], repositories: null, repositoriesAt: null, quota: null, fetchedAt: requestedAt, requestedAt, source: "live", error: null } };
  };
  const people = () => {
    guard.handlers.organization_members = () => ({ members: [{ userId: "u-bob", email: "bob@example.com", displayName: "Bob", role: "member" }], pendingInvites: [], viewerRole: "owner", canManageMembers: true, removedOnDelete: [], runtimeFacts: { available: true }, contextRevision: "r" });
  };
  let woken: FakeRuntime;
  let wokenClient: WorkspaceRpcClient;
  let closedFirst: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    people();
    runtime.collab = { you: ALICE, participants: [], leases: [] };
    // What Bob's wake brings up: another runtime generation and process, reached over another attachment.
    woken = new FakeRuntime();
    woken.generation = 4;
    woken.epoch = "e2";
    wokenClient = new WorkspaceRpcClient(woken);
    // The api layer closes a connection's client with it.
    closedFirst = vi.fn(() => client.close());
    mocks.workspaceConnection
      .mockReset()
      .mockImplementationOnce(async () => ({ target, client, activate, close: closedFirst }))
      .mockImplementation(async () => ({ target, client: wokenClient, activate, close: vi.fn() }));
  });
  afterEach(() => {
    wokenClient.close();
    // The roster is read once per session; the next test names its own people.
    resetPeople();
  });

  async function openAsAlice() {
    listed("ready", 1);
    runtime.tabs = [tabInfo()];
    const view = render(wrap(<CloudHarness />));
    await waitFor(() => expect(mocks.workspaceConnection).toHaveBeenCalledTimes(1));
    await act(async () => runtime.connectShared(ALICE, "manage"));
    await screen.findByText("Fix login redirect");
    await waitFor(() => expect(runtime.methods("collab.state").length).toBeGreaterThan(0));
    expect(chip()).toBe("Live");
    return () => view.rerender(wrap(<CloudHarness />));
  }

  // #1288: the view is not torn down for it. The connection's own supervisor
  // opens again (with `connect`) and comes up on the new runtime generation.
  it("opens its connection again with connect, subscribes again, shows the other person's turn and lease, and reads Live only once the transport is up", async () => {
    const relist = await openAsAlice();

    // Alice stops it. The list has the operation: Stopping…, never Starting, and not Live for the whole stop.
    await act(async () => {
      listed("ready", Date.now(), "suspend");
      relist();
    });
    expect(chip()).toBe("Stopping…");
    await act(async () => runtime.emit({ state: "reconnecting", attempt: 1, reason: "4100 runtime gone", retryInMs: 250 }));
    expect(chip()).toBe("Stopping…");
    await act(async () => runtime.emit({ state: "waitingForRuntime" }));
    expect(chip()).toBe("Stopping…");
    await act(async () => {
      listed("suspended", Date.now());
      relist();
    });
    // The transport has not found out yet: Stopped, not Starting.
    expect(chip()).toBe("Stopped");
    await act(async () => runtime.emit({ state: "suspended" }));
    expect(chip()).toBe("Stopped");
    expect(mocks.workspaceConnection).toHaveBeenCalledTimes(1);

    // Bob sends: the mailbox wakes the workspace, his turn runs in a new runtime generation, and he drives the tab.
    const before = new Map(["session.tabs", "session.list", "session.subscribe", "collab.state", "pty.list", "git.repositories"].map((method) => [method, runtime.methods(method).length]));
    runtime.generation = 4;
    runtime.epoch = "e2";
    runtime.tabs = [tabInfo({ status: "idle", lastSeq: seq + 2 })];
    runtime.events = [ev({ type: "user_message", text: "bob asks from his desktop", queued: false }), ev({ type: "assistant_text", text: "the answer to bob" })];
    runtime.collab = {
      you: ALICE,
      participants: [{ userId: "u-bob", role: "driver", canApprove: false, surfaces: 1, tabId: "t-1", activity: "viewing", since: 1 }],
      leases: [{ tabId: "t-1", holderId: "u-bob", acquiredAt: 1, expiresAt: Date.now() + 60_000 }],
    };
    // A list asked for after the transport stopped says the machine runs again.
    await act(async () => {
      listed("ready", Date.now() + 1_000);
      relist();
    });
    await waitFor(() => expect(activate).toHaveBeenCalledWith("connect"));
    // The same connection opens again: nothing attaches anew, nothing is torn down.
    expect(mocks.workspaceConnection).toHaveBeenCalledTimes(1);
    expect(closedFirst).not.toHaveBeenCalled();
    // The list says ready, but the transport is not up: Connecting…, never Live.
    await act(async () => runtime.emit({ state: "opening" }));
    expect(chip()).toBe("Connecting…");
    await act(async () => runtime.emit({ state: "connecting", attempt: 1 }));
    expect(chip()).toBe("Connecting…");
    // The session stayed on screen the whole time.
    expect(screen.getByText("Fix login redirect")).toBeTruthy();

    await act(async () => runtime.connectShared(ALICE, "manage"));
    expect(chip()).toBe("Live");
    // Everything is read and subscribed again on the new runtime.
    await waitFor(() => {
      for (const [method, count] of before) expect(runtime.methods(method).length, method).toBeGreaterThan(count);
    });
    // Bob's turn, which ran while this pane had no connection, is here.
    expect(await screen.findByText("bob asks from his desktop")).toBeTruthy();
    expect(await screen.findByText("the answer to bob")).toBeTruthy();
    // So is his lease: never "No one is driving" while he drives.
    await waitFor(() => expect(screen.getByTestId("cloud-agent-driver").textContent).toBe("Driving: Bob"));
    expect((await screen.findAllByTestId("session-presence-person")).length).toBe(1);

    // Events flow on the new subscription.
    await act(async () => runtime.stream(ev({ type: "assistant_text", text: "streamed after the wake" })));
    expect(await screen.findByText("streamed after the wake")).toBeTruthy();

    // Lease RPC works: no "RPC transport unavailable".
    fireEvent.click(screen.getByRole("button", { name: "Take over" }));
    await waitFor(() => expect(runtime.methods("lease.takeOver")).toHaveLength(1));
    await waitFor(() => expect(screen.getByTestId("cloud-agent-driver").textContent).toBe("You are driving"));
    expect(screen.getByTestId("cloud-agent-lease").textContent).not.toContain("RPC transport unavailable");

    // Looking never wakes compute: one `connect` attachment, opened again with `connect`, nothing raised to `wake`, nothing resumed.
    expect(mocks.workspaceConnection.mock.calls.map((call) => call[1])).toEqual(["connect"]);
    expect(activate.mock.calls).toEqual([["connect"]]);
    expect(guard.calls.map((call) => call.command)).not.toContain("cloud_workspace_resume");
    expect(guard.violations).toEqual([]);
  });

  it("never reads Live over a connection that was closed underneath the view", async () => {
    await openAsAlice();
    // Closed for good (the workspace was deleted here): the view's lease is over.
    await act(async () => closeCloudConnection({ orgId: ORG, workspaceId: WS }));
    expect(closedFirst).toHaveBeenCalledTimes(1);
    expect(chip()).not.toBe("Live");
    expect(screen.queryByTestId("cloud-agent-lease")).toBeNull();
    expect(mocks.workspaceConnection).toHaveBeenCalledTimes(1);
  });

  it("stays Stopped, and attaches nothing, while only an older list says the workspace runs", async () => {
    const relist = await openAsAlice();
    await act(async () => runtime.emit({ state: "suspended" }));
    // The list in hand was asked for before the transport stopped: it is the stale one, and is read again.
    expect(chip()).toBe("Stopped");
    await waitFor(() => expect(mocks.refreshCatalog).toHaveBeenCalledWith(ORG));
    await act(async () => {
      listed("suspended", Date.now());
      relist();
    });
    expect(chip()).toBe("Stopped");
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(mocks.workspaceConnection).toHaveBeenCalledTimes(1);
    expect(activate).not.toHaveBeenCalled();
  });
});

// Found in the same test: after a reconnect Bob's pane kept "chunk 98 of 150"
// and "Working" for 40 s or more after the turn had finished.
describe("a turn that finished while this desktop was away", () => {
  afterEach(() => resetPeople());

  it("is not left Working after a reconnect: the runtime's tab list and the transcript tail are read again", async () => {
    runtime.tabs = [tabInfo({ status: "in_progress" })];
    runtime.events = [ev({ type: "user_message", text: "count to 150", queued: false }), ev({ type: "assistant_text", text: "chunk 98 of 150" })];
    render(wrap(<CloudHarness />));
    await waitFor(() => expect(mocks.workspaceConnection).toHaveBeenCalled());
    await act(async () => runtime.connect("manage"));
    expect(await screen.findByText("chunk 98 of 150")).toBeTruthy();
    expect(within(composer()).getByRole("button", { name: "Queue" })).toBeTruthy();
    const tabReads = runtime.methods("session.tabs").length;
    const subscriptions = runtime.methods("session.subscribe").length;

    // The link drops; the turn finishes meanwhile, and its status change is never delivered.
    await act(async () => runtime.emit({ state: "reconnecting", attempt: 1, reason: "4104 relay restarting", retryInMs: 250 }));
    runtime.tabs = [tabInfo({ status: "completed" })];
    runtime.events = [...runtime.events, ev({ type: "assistant_text", text: "chunk 150 of 150" }), ev({ type: "turn_completed", status: "ok", authFailed: false })];
    await act(async () => runtime.connect("manage"));

    await waitFor(() => expect(runtime.methods("session.tabs").length).toBeGreaterThan(tabReads));
    await waitFor(() => expect(runtime.methods("session.subscribe").length).toBeGreaterThan(subscriptions));
    expect(await screen.findByText("chunk 150 of 150")).toBeTruthy();
    await waitFor(() => expect(within(composer()).getByRole("button", { name: "Send" })).toBeTruthy());
    expect(within(composer()).queryByRole("button", { name: "Queue" })).toBeNull();
    expect(guard.violations).toEqual([]);
  });

  it("is not left Working while the connection is away: the checkpoint says it finished", async () => {
    runtime.tabs = [tabInfo({ status: "in_progress", lastSeq: seq + 2 })];
    runtime.events = [ev({ type: "user_message", text: "count to 150", queued: false }), ev({ type: "assistant_text", text: "chunk 98 of 150" })];
    render(wrap(<CloudHarness />));
    await waitFor(() => expect(mocks.workspaceConnection).toHaveBeenCalled());
    await act(async () => runtime.connect("manage"));
    expect(await screen.findByText("chunk 98 of 150")).toBeTruthy();
    expect(within(composer()).getByRole("button", { name: "Queue" })).toBeTruthy();

    // The turn finishes and is checkpointed while this desktop cannot reach the runtime.
    const tail = [ev({ type: "assistant_text", text: "chunk 150 of 150" }), ev({ type: "turn_completed", status: "ok", authFailed: false })];
    guard.handlers.cloud_agent_checkpoint = () => ({
      epoch: 1,
      version: 2,
      projection: { v: 1, tabId: "t-1", sessionId: "s-1", title: "Fix login", harness: "claude", model: "", effort: null, permissionMode: "bypassPermissions", status: "idle", process: "running", followUps: [], events: tail, truncated: false, updatedAt: 2 },
    });
    const sent = runtime.sent.length;
    await act(async () => runtime.emit({ state: "reconnecting", attempt: 1, reason: "4104 relay restarting", retryInMs: 250 }));
    expect(screen.getByTestId("session-connection").textContent).toBe("Reconnecting…");
    expect(await screen.findByText("chunk 150 of 150")).toBeTruthy();
    await waitFor(() => expect(within(composer()).getByRole("button", { name: "Send" })).toBeTruthy());
    // Only a checkpoint was read: nothing went to the runtime, and nothing was woken.
    expect(runtime.sent.length).toBe(sent);
    expect(activate).not.toHaveBeenCalled();
    expect(guard.violations).toEqual([]);
  });

  it("is not left Working when a share comes back on the connection that was kept", async () => {
    const ME = { userId: "u-me", role: "driver", canApprove: false };
    const item = workspaceItem("ready", "participate");
    item.workspace.accessMode = "organization";
    item.workspace.you = { role: "driver", canApprove: false };
    setCatalog(item);
    guard.handlers.organization_members = () => ({ members: [], pendingInvites: [], viewerRole: "member", canManageMembers: false, removedOnDelete: [], runtimeFacts: { available: true }, contextRevision: "r" });
    runtime.collab = { you: ME, participants: [], leases: [] };
    runtime.tabs = [tabInfo({ status: "in_progress" })];
    runtime.events = [ev({ type: "user_message", text: "count to 150", queued: false }), ev({ type: "assistant_text", text: "chunk 98 of 150" })];
    render(wrap(<CloudHarness />));
    await waitFor(() => expect(mocks.workspaceConnection).toHaveBeenCalled());
    await act(async () => runtime.connectShared(ME));
    expect(await screen.findByText("chunk 98 of 150")).toBeTruthy();

    // The share is revoked mid-turn; the turn finishes; then the workspace is shared again. No reconnect happens.
    await act(async () => runtime.notify("collab.you", { you: { ...ME, role: "none", listed: true } }));
    await screen.findByTestId("cloud-access-removed");
    const tabReads = runtime.methods("session.tabs").length;
    runtime.tabs = [tabInfo({ status: "completed" })];
    runtime.events = [...runtime.events, ev({ type: "assistant_text", text: "chunk 150 of 150" }), ev({ type: "turn_completed", status: "ok", authFailed: false })];
    runtime.collab.you = ME;
    await act(async () => runtime.notify("collab.you", { you: { ...ME, listed: true } }));
    await waitFor(() => expect(screen.queryByTestId("cloud-access-removed")).toBeNull());

    await waitFor(() => expect(runtime.methods("session.tabs").length).toBeGreaterThan(tabReads));
    expect(await screen.findByText("chunk 150 of 150")).toBeTruthy();
    await waitFor(() => expect(within(composer()).queryByRole("button", { name: "Queue" })).toBeNull());
    expect(mocks.workspaceConnection).toHaveBeenCalledTimes(1);
    expect(guard.violations).toEqual([]);
  });
});

// PRO-110: the notice lived only in the old workspace view, so a tab of a session never showed it.
describe("a cloud tab whose agent has no way to sign in", () => {
  const SIGN_IN = { provider: "claude", state: "not-connected", reason: null };
  /** The notice over a tab, in that tab's own panel (the others stay mounted, hidden). */
  const noticeOver = (tabId: string) => document.getElementById(`session-agent-panel-${tabId}`)?.querySelector<HTMLElement>('[data-testid="cloud-agent-sign-in"]') ?? null;

  /** The organization's login was removed; then a second Claude Code tab is added to the session. */
  async function addTabAfterTheLoginWasRemoved() {
    await openConnected();
    expect(noticeOver("t-1")).toBeNull();
    const added = tabInfo({ tabId: "t-2", title: null, signIn: SIGN_IN });
    runtime.tabs = [tabInfo(), added];
    runtime.sessions = [{ ...runtimeSession(), tabs: [...runtimeSession().tabs, { id: "t-2", harness: "claude", model: "", permissionMode: "bypassPermissions", status: "idle", created: "", modified: "" }] }];
    await act(async () => runtime.notify("session.tabs", { tabs: runtime.tabs }));
    act(() => selectSessionTab(KEY, { kind: "agent", id: "t-2" }));
  }

  it("says so over the new tab, with the way to the organization's Agent logins for an admin", async () => {
    mocks.role = "admin";
    await addTabAfterTheLoginWasRemoved();
    const shown = await waitFor(() => noticeOver("t-2")!);
    expect(shown.textContent).toContain("Needs sign-in: Claude Code isn't connected for this organization");
    fireEvent.click(within(shown).getByRole("button", { name: "Open Agent logins" }));
    expect(takeOrganizationRequest()).toBe(ORG);

    // The tab that started signed in is not held to the removed login.
    act(() => selectSessionTab(KEY, { kind: "agent", id: "t-1" }));
    await waitFor(() => expect(document.getElementById("session-agent-panel-t-1")?.getAttribute("aria-hidden")).toBe("false"));
    expect(noticeOver("t-1")).toBeNull();
    expect(guard.violations).toEqual([]);
  });

  // #667: the provider refused the organization's login. The runtime says so of the tab, and the failed turn carries
  // the agent's own last line.
  it("names the organization whose login was refused, shows what the agent said, and opens its sign-in again", async () => {
    mocks.role = "owner";
    const said = "API Error: 401 OAuth token has expired · Please run /login";
    runtime.events = [
      ev({ type: "user_message", text: "fix the build", queued: false }),
      ev({ type: "turn_completed", status: "error", finalText: "The agent is signed out, or its sign-in expired. Sign in again, then retry.", authFailed: true, detail: said }),
    ];
    await openConnected();
    runtime.tabs = [tabInfo({ signIn: { provider: "claude", state: "sign-in-required", reason: "provider-refused" } })];
    await act(async () => runtime.notify("session.tabs", { tabs: runtime.tabs }));
    const shown = await waitFor(() => noticeOver("t-1")!);
    expect(shown.textContent).toContain("Claude Code sign-in for Acme was revoked or expired, so it can't take prompts here. Sign in again, then start the agent or send again.");
    expect((await screen.findByTestId("agent-said")).textContent).toContain(said);
    fireEvent.click(within(shown).getByRole("button", { name: "Sign in again" }));
    expect(takeOrganizationRequest()).toBe(ORG);
    expect(takeAgentLoginsRequest(ORG)).toBe(true);
    expect(takeAgentLoginsSignIn(ORG)).toBe("claude");
    expect(takeAgentLoginsSignIn(ORG)).toBeNull();
    expect(guard.violations).toEqual([]);
  });

  it("tells a member whose agent's login was refused to ask an owner or admin, with nothing to press", async () => {
    mocks.role = "member";
    await openConnected();
    runtime.tabs = [tabInfo({ signIn: { provider: "claude", state: "sign-in-required", reason: "provider-refused" } })];
    await act(async () => runtime.notify("session.tabs", { tabs: runtime.tabs }));
    const shown = await waitFor(() => noticeOver("t-1")!);
    expect(shown.textContent).toContain("Ask an owner or admin to sign it in again, then send again.");
    expect(within(shown).queryByRole("button")).toBeNull();
  });

  it("tells a member to ask an owner or admin, and goes once the runtime says the agent can sign in", async () => {
    await addTabAfterTheLoginWasRemoved();
    const shown = await waitFor(() => noticeOver("t-2")!);
    expect(shown.textContent).toContain("Ask an owner or admin to connect it");
    expect(within(shown).queryByRole("button", { name: "Open Agent logins" })).toBeNull();

    // A login connected again: the runtime's next tab list has no sign-in for it.
    runtime.tabs = runtime.tabs.map((tab) => ({ ...tab, signIn: undefined }));
    await act(async () => runtime.notify("session.tabs", { tabs: runtime.tabs }));
    await waitFor(() => expect(noticeOver("t-2")).toBeNull());
    expect(guard.violations).toEqual([]);
  });
});

describe("center tab bar removal on cloud sessions", () => {
  it("never renders a center New tab button or center tab strip (sessions live in the left sidebar)", async () => {
    await openConnected();
    expect(screen.queryByRole("button", { name: "New tab", hidden: true })).toBeNull();
    expect(screen.queryByTestId("header-tab-actions")).toBeNull();
    expect(screen.queryByTestId("workspace-tab-strip")).toBeNull();
  });
});

describe("a shared cloud workspace in SessionView (PRO-30)", () => {
  const ME = { userId: "u-me", role: "driver", canApprove: false };
  const shared = (role: "manager" | "driver" | "viewer" | "none", canApprove = false, state: CloudWorkspaceListItem["workspace"]["state"] = "ready") => {
    const item = workspaceItem(state, "participate");
    item.workspace.accessMode = "organization";
    item.workspace.you = { role, canApprove };
    item.workspace.sharedWith = 2;
    return item;
  };
  const names = () => {
    guard.handlers.organization_members = () => ({ members: [{ userId: "u-alice", email: "alice@example.com", displayName: "Alice", role: "member" }], pendingInvites: [], viewerRole: "member", canManageMembers: false, removedOnDelete: [], runtimeFacts: { available: true }, contextRevision: "r" });
  };
  async function openShared(you: typeof ME) {
    runtime.tabs = [tabInfo()];
    render(wrap(<CloudHarness />));
    await waitFor(() => expect(mocks.workspaceConnection).toHaveBeenCalled());
    await act(async () => runtime.connectShared(you));
    await screen.findByText("Fix login redirect");
    await waitFor(() => expect(runtime.methods("collab.state").length).toBeGreaterThan(0));
  }

  it("lets a driver on a participate attachment send, and shows who else is here", async () => {
    names();
    setCatalog(shared("driver"));
    runtime.collab = {
      you: ME,
      participants: [
        { userId: "u-me", role: "driver", canApprove: false, surfaces: 1, tabId: "t-1", activity: "viewing", since: 1 },
        { userId: "u-alice", role: "manager", canApprove: true, surfaces: 1, tabId: "t-1", activity: "typing", since: 2 },
      ],
      leases: [],
    };
    await openShared(ME);
    // No "View only": a driver sends through the mailbox like a manager, and the chips say so.
    expect(screen.queryAllByRole("note").some((note) => note.textContent?.startsWith("View only"))).toBe(false);
    expect(screen.getAllByTestId("cloud-access-chip").map((chip) => chip.textContent)).toEqual(["Driver"]);
    expect(screen.getByTestId("session-connection").textContent).toBe("Live");
    const faces = await screen.findAllByTestId("session-presence-person");
    expect(faces).toHaveLength(1);
    await waitFor(() => expect(faces[0]!.getAttribute("title")).toBe("Alice · Admin · typing · on Fix login"));
    // What this person looks at is their presence.
    await waitFor(() => expect(runtime.methods("presence.update").map((frame) => frame.params)).toContainEqual({ tabId: "t-1", activity: "viewing" }));
    fireEvent.change(screen.getByLabelText("Prompt"), { target: { value: "add a test" } });
    fireEvent.click(within(composer()).getByRole("button", { name: "Send" }));
    await waitFor(() => expect(enqueued.find((entry) => entry.kind === "send")?.payload).toEqual({ text: "add a test" }));
    // The lease bar says nobody drives yet and offers the wheel.
    expect((await screen.findByTestId("cloud-agent-lease")).textContent).toContain("No one is driving");
    expect(guard.violations).toEqual([]);
  });

  it("keeps the composer closed while someone else holds the tab's lease", async () => {
    names();
    setCatalog(shared("driver"));
    runtime.collab = { you: ME, participants: [], leases: [{ tabId: "t-1", holderId: "u-alice", acquiredAt: 1, expiresAt: Date.now() + 60_000 }] };
    await openShared(ME);
    await waitFor(() => expect(screen.getAllByRole("note").some((note) => note.textContent === "Alice is driving this tab. You can send once they release it.")).toBe(true));
    expect(screen.getByTestId("cloud-agent-driver").textContent).toBe("Driving: Alice");
    fireEvent.change(screen.getByLabelText("Prompt"), { target: { value: "me too" } });
    fireEvent.click(within(composer()).getByRole("button", { name: "Send" }));
    await act(async () => undefined);
    expect(enqueued.filter((entry) => entry.kind === "send")).toEqual([]);
    expect(guard.violations).toEqual([]);
  });

  it("does not let a driver without approval rights answer a permission request", async () => {
    names();
    setCatalog(shared("driver"));
    runtime.collab = { you: ME, participants: [], leases: [] };
    runtime.events = [
      ev({ type: "permission_requested", requestId: "req-1", toolUseId: "tool-1", toolName: "Bash", input: { command: "ls" }, options: [{ id: "allow", label: "Allow", kind: "allow_once" }] } as Payload),
    ];
    runtime.tabs = [tabInfo({ status: "waiting" })];
    render(wrap(<CloudHarness />));
    await waitFor(() => expect(mocks.workspaceConnection).toHaveBeenCalled());
    await act(async () => runtime.connectShared(ME));
    await screen.findByTestId("permission-title");
    const allow = await screen.findByRole("button", { name: /^Allow/ });
    expect((allow as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("answer-blocked").textContent).toBe("Waiting for someone who can approve");
    fireEvent.click(allow);
    await act(async () => undefined);
    expect(enqueued.filter((entry) => entry.kind === "permission-decision")).toEqual([]);
  });

  it("shows a viewer the lock chip and a closed composer, awake or asleep", async () => {
    names();
    setCatalog(shared("viewer"));
    runtime.collab = { you: { ...ME, role: "viewer" }, participants: [], leases: [] };
    await openShared({ ...ME, role: "viewer" });
    expect(screen.getByTestId("cloud-access-chip").textContent).toBe("View only");
    expect(screen.getAllByRole("note").some((note) => note.textContent === "You can view this workspace; ask an admin for driver access")).toBe(true);
    fireEvent.change(screen.getByLabelText("Prompt"), { target: { value: "hello" } });
    fireEvent.click(within(composer()).getByRole("button", { name: "Send" }));
    await act(async () => undefined);
    expect(enqueued).toEqual([]);
    cleanup();

    // A stopped workspace: nothing connects, and the list's role still gates.
    resetCloudConnections();
    setCatalog(shared("viewer", false, "suspended"));
    cache["t-1"] = { tab: tabInfo(), events: [], cursor: null, checkpoint: null, unread: false, completed: false, updatedAt: 1 };
    render(wrap(<CloudHarness />));
    await act(async () => runtime.emit({ state: "suspended" }));
    expect((await screen.findByTestId("cloud-access-chip")).textContent).toBe("View only");
    expect(screen.getAllByRole("note").some((note) => note.textContent === "You can view this workspace; ask an admin for driver access")).toBe(true);
    fireEvent.change(screen.getByLabelText("Prompt"), { target: { value: "wake up" } });
    fireEvent.click(within(composer()).getByRole("button", { name: "Send" }));
    await act(async () => undefined);
    expect(enqueued).toEqual([]);
    expect(activate).not.toHaveBeenCalled();
  });

  it("locks the model, effort and mode for a driver who may not approve (review M1)", async () => {
    names();
    setCatalog(shared("driver"));
    runtime.collab = { you: ME, participants: [], leases: [] };
    await openShared(ME);
    expect((await screen.findByTestId("settings-locked")).textContent).toMatch(/^Only a workspace admin or someone who can approve/);
    fireEvent.click(screen.getByRole("button", { name: "Use opus" }));
    fireEvent.click(screen.getByRole("button", { name: "Plan mode" }));
    await act(async () => undefined);
    expect(runtime.methods("session.configure")).toEqual([]);
    expect(enqueued).toEqual([]);
  });

  it("PRO-88: a driver takes control of a terminal in the Right Sidebar dock only with the right to approve permissions", async () => {
    names();
    runtime.terminals = [{ ...runtime.terminals[0]!, control: "other", controllerId: "u-alice" }];
    setCatalog(shared("driver"));
    runtime.collab = { you: ME, participants: [], leases: [] };
    await openShared(ME);
    await waitFor(() => expect(runtime.methods("pty.list").length).toBeGreaterThan(0));
    const dock = await screen.findByTestId("cloud-terminal-dock");
    fireEvent.click(within(dock).getByRole("tab", { name: "Terminal 1" }));
    const viewer = await within(dock).findByTestId("cloud-terminal-viewer");
    expect(viewer.textContent).toContain("You can watch; typing in a terminal needs the right to approve permissions");
    expect(within(dock).queryByRole("button", { name: "Take control" })).toBeNull();
    // The runtime says they may approve now: the same view offers control.
    await act(async () => runtime.notify("collab.you", { you: { ...ME, canApprove: true } }));
    expect(await within(dock).findByRole("button", { name: "Take control" })).toBeTruthy();
    expect(runtime.methods("pty.control")).toEqual([]);
  });

  it("PRO-22: the composer lists the runtime's slash commands, and a plain driver is told why theirs are fewer", async () => {
    names();
    setCatalog(shared("driver"));
    runtime.collab = { you: ME, participants: [], leases: [] };
    runtime.commands = { commands: [{ name: "compact", description: "Shorten the conversation", source: "builtin" }], restricted: true };
    await openShared(ME);
    const listed = async () => {
      const button = screen.getByTestId("list-commands");
      delete button.dataset.listed;
      fireEvent.click(button);
      await waitFor(() => expect(button.dataset.listed).toBeDefined());
      return button.dataset.listed;
    };
    expect(await listed()).toBe("/compact|Other commands need someone who can approve permissions.");
    expect(runtime.methods("session.commands").map((frame) => frame.params)).toEqual([{ sessionId: "s-1", tabId: "t-1" }]);
    const restrictedKey = screen.getByTestId("list-commands").dataset.key;
    // They may approve now: the list is another one, read again as the runtime gives it to an approver.
    runtime.commands = { commands: [{ name: "compact", description: "", source: "builtin" }, { name: "review", description: "", source: "builtin" }], restricted: false };
    await act(async () => runtime.notify("collab.you", { you: { ...ME, canApprove: true } }));
    await waitFor(() => expect(screen.getByTestId("list-commands").dataset.key).not.toBe(restrictedKey));
    expect(await listed()).toBe("/compact|/review|");
    expect(runtime.methods("session.commands")).toHaveLength(2);
    expect(guard.violations).toEqual([]);
  });

  it("hides Stop from a driver while someone else drives the running turn", async () => {
    names();
    setCatalog(shared("driver", true));
    runtime.tabs = [tabInfo({ status: "in_progress" })];
    runtime.collab = { you: { ...ME, canApprove: true }, participants: [], leases: [{ tabId: "t-1", holderId: "u-alice", acquiredAt: 1, expiresAt: Date.now() + 60_000 }] };
    render(wrap(<CloudHarness />));
    await waitFor(() => expect(mocks.workspaceConnection).toHaveBeenCalled());
    await act(async () => runtime.connectShared({ ...ME, canApprove: true }));
    await screen.findByText("Fix login redirect");
    await waitFor(() => expect(screen.getByTestId("cloud-agent-driver").textContent).toBe("Driving: Alice"));
    expect(within(composer()).queryByRole("button", { name: "Stop" })).toBeNull();
    // An approving driver may still change the settings.
    expect(screen.queryByTestId("settings-locked")).toBeNull();
  });

  it("gives a demoted admin's manage attachment no writes or terminal creation", async () => {
    names();
    setCatalog(shared("viewer"));
    runtime.collab = { you: { ...ME, role: "viewer" }, participants: [], leases: [] };
    runtime.tabs = [tabInfo()];
    render(wrap(<CloudHarness />));
    await waitFor(() => expect(mocks.workspaceConnection).toHaveBeenCalled());
    await act(async () => runtime.connectShared({ ...ME, role: "viewer" }, "manage"));
    await screen.findByText("Fix login redirect");
    expect(screen.getByTestId("cloud-access-chip").textContent).toBe("View only");
    // Git and files: read-only with the reason.
    expect((await screen.findByTestId("panel-read-only")).textContent).toMatch(/View only|driver access/);
    await waitFor(() => expect(runtime.methods("pty.list").length).toBeGreaterThan(0));
    const dock = await screen.findByTestId("cloud-terminal-dock");
    fireEvent.click(within(dock).getByRole("tab", { name: "Terminal 1" }));
    await within(dock).findByTestId("xterm");
    expect(within(dock).queryByRole("button", { name: "Take control" })).toBeNull();
    expect((within(dock).getByRole("button", { name: /New terminal/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("offers the waking Terminal dock action on a stopped workspace only to someone who would manage it", async () => {
    const asleep = async (role: "manager" | "driver" | "viewer") => {
      resetCloudConnections();
      const item = shared(role, role !== "viewer", "suspended");
      if (role === "manager") item.workspace.authority = "manage";
      setCatalog(item);
      render(wrap(<CloudHarness />));
      await act(async () => runtime.emit({ state: "suspended" }));
      await screen.findByTestId("session-connection");
      return screen.findByTestId("cloud-terminal-dock");
    };
    for (const role of ["driver", "viewer"] as const) {
      const dock = await asleep(role);
      expect((within(dock).getByRole("button", { name: /New terminal/ }) as HTMLButtonElement).disabled).toBe(true);
      cleanup();
    }
    const dock = await asleep("manager");
    expect((within(dock).getByRole("button", { name: /New terminal/ }) as HTMLButtonElement).disabled).toBe(false);
    expect(activate).not.toHaveBeenCalled();
  });
});

// PRO-28 acceptance pass: the Ports panel had no entry in a session, and none at all for someone it was shared with.
describe("Ports and previews in a cloud session (PRO-28)", () => {
  const ME = { userId: "u-me", role: "driver", canApprove: false };
  const sharedAs = (role: "manager" | "driver" | "viewer", canApprove: boolean, state: CloudWorkspaceListItem["workspace"]["state"] = "ready") => {
    const item = workspaceItem(state, "participate");
    item.workspace.accessMode = "organization";
    item.workspace.you = { role, canApprove };
    item.workspace.sharedWith = 2;
    return item;
  };
  const panelTab = () => screen.queryByTestId("panel-core-tab-ports");
  async function chipMenu() {
    mouseClick(screen.getByTestId("session-location"));
    return screen.findByRole("menu");
  }

  it("opens on demand in the open-tabs-only side panel and appears in the workspace menu for a manager", async () => {
    await openConnected();
    // Open-tabs-only side panel does not statically mount Ports until requested.
    expect(panelTab()).toBeNull();
    expect(screen.queryByTestId("panel-ports")).toBeNull();
    const workspace = await chipMenu();
    fireEvent.click(within(workspace).getByRole("menuitem", { name: /Ports and previews/ }));
    // The panel opens and selects Ports; this runtime has no ports/1, and the panel says so.
    expect(await screen.findByTestId("panel-ports")).toBeTruthy();
    expect(panelTab()).toBeTruthy();
    expect(screen.getByTestId("cloud-ports-unsupported")).toBeTruthy();
    fireEvent.click(screen.getByTestId("right-panel-new-tab"));
    fireEvent.click(screen.getByTestId("hub-open-files"));
    await waitFor(() => expect(screen.queryByTestId("panel-ports")).toBeNull());
    const workspaceAgain = await chipMenu();
    fireEvent.click(within(workspaceAgain).getByRole("menuitem", { name: /Ports and previews/ }));
    expect(await screen.findByTestId("panel-ports")).toBeTruthy();
  });

  it("is offered to a driver who may approve, the person a workspace is shared with", async () => {
    setCatalog(sharedAs("driver", true));
    runtime.collab = { you: { ...ME, canApprove: true }, participants: [], leases: [] };
    runtime.tabs = [tabInfo()];
    render(wrap(<CloudHarness />));
    await waitFor(() => expect(mocks.workspaceConnection).toHaveBeenCalled());
    await act(async () => runtime.connectShared({ ...ME, canApprove: true }));
    await screen.findByText("Fix login redirect");
    const menu = await chipMenu();
    const portsItem = within(menu).getByRole("menuitem", { name: /Ports and previews/ });
    expect(portsItem).toBeTruthy();
    fireEvent.click(portsItem);
    await waitFor(() => expect(panelTab()).toBeTruthy());
  });

  it("is left out everywhere for a viewer and a driver who may not approve", async () => {
    for (const role of ["viewer", "driver"] as const) {
      resetCloudConnections();
      resetCollab();
      setCatalog(sharedAs(role, false));
      runtime = new FakeRuntime();
      client = new WorkspaceRpcClient(runtime);
      runtime.collab = { you: { ...ME, role }, participants: [], leases: [] };
      runtime.tabs = [tabInfo()];
      render(wrap(<CloudHarness />));
      await waitFor(() => expect(mocks.workspaceConnection).toHaveBeenCalled());
      await act(async () => runtime.connectShared({ ...ME, role }));
      await screen.findByText("Fix login redirect");
      await waitFor(() => expect(runtime.methods("collab.state").length).toBeGreaterThan(0));
      expect(panelTab()).toBeNull();
      const workspace = await chipMenu();
      expect(within(workspace).queryByRole("menuitem", { name: /Ports and previews/ })).toBeNull();
      cleanup();
    }
  });

  // Found in the live run: after a stop and resume the panel came back on Changes, so the closed preview went unseen.
  it("keeps the side panel on Ports when the connection drops and comes back", async () => {
    await openConnected();
    const menu = await chipMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: /Ports and previews/ }));
    expect(await screen.findByTestId("panel-ports")).toBeTruthy();
    await act(async () => runtime.emit({ state: "reconnecting", attempt: 1, reason: "closed", retryInMs: 1000 }));
    const offline = await screen.findByTestId("cloud-panel-offline-ports");
    expect(within(offline).getByTestId("cloud-ports-restarting").textContent).toContain("Reconnecting");
    await act(async () => runtime.connect());
    expect(await screen.findByTestId("panel-ports")).toBeTruthy();
  });

  it("says where previews stand while the workspace is stopped, and wakes nothing", async () => {
    setCatalog(workspaceItem("suspended"));
    render(wrap(<CloudHarness />));
    await act(async () => runtime.emit({ state: "suspended" }));
    const ports = await screen.findByTestId("cloud-panel-offline-ports");
    expect(within(ports).getByTestId("cloud-ports-stopped").textContent).toContain("Looking here never starts it");
    const menu = await chipMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: /Ports and previews/ }));
    expect(activate).not.toHaveBeenCalled();
  });
});

// The live two-user test of PRO-30: what each person was shown, and what they must be shown instead.
describe("sharing states found in the live two-user test", () => {
  const ME = { userId: "u-me", role: "driver", canApprove: false };
  const shared = (role: "manager" | "driver" | "viewer" | "none", canApprove = false, state: CloudWorkspaceListItem["workspace"]["state"] = "ready") => {
    const item = workspaceItem(state, "participate");
    item.workspace.accessMode = "organization";
    item.workspace.you = { role, canApprove };
    item.workspace.sharedWith = 2;
    return item;
  };
  const names = () => {
    guard.handlers.organization_members = () => ({ members: [{ userId: "u-alice", email: "alice@example.com", displayName: "Alice", role: "member" }], pendingInvites: [], viewerRole: "member", canManageMembers: false, removedOnDelete: [], runtimeFacts: { available: true }, contextRevision: "r" });
  };
  async function openShared(you: typeof ME) {
    render(wrap(<CloudHarness />));
    await waitFor(() => expect(mocks.workspaceConnection).toHaveBeenCalled());
    await act(async () => runtime.connectShared(you));
    await screen.findByText("Fix login redirect");
    await waitFor(() => expect(runtime.methods("collab.state").length).toBeGreaterThan(0));
  }
  const chips = () => screen.queryAllByTestId("cloud-access-chip").map((chip) => chip.textContent);
  /** The runtime's member list changed this person's role: `collab.you`, and `collab.state` agrees from then on. */
  const becomes = (role: string, canApprove = false) => {
    const you = { userId: "u-me", role, canApprove };
    if (runtime.collab) runtime.collab.you = you;
    runtime.notify("collab.you", { you: { ...you, listed: true } });
  };

  it("replaces the open session with the lock pane when the share is revoked, and clears every stale control", async () => {
    names();
    setCatalog(shared("driver", true));
    const me = { ...ME, canApprove: true };
    runtime.tabs = [tabInfo({ status: "in_progress" })];
    runtime.collab = {
      you: me,
      participants: [
        { userId: "u-me", role: "driver", canApprove: true, surfaces: 1, tabId: "t-1", activity: "viewing", since: 1 },
        { userId: "u-alice", role: "manager", canApprove: true, surfaces: 1, tabId: "t-1", activity: "viewing", since: 2 },
      ],
      leases: [{ tabId: "t-1", holderId: "u-me", acquiredAt: 1, expiresAt: Date.now() + 60_000 }],
    };
    const closed = vi.fn();
    mocks.workspaceConnection.mockImplementation(async () => ({ target: { kind: "cloud", organizationId: ORG, workspaceId: WS }, client, activate, close: closed }));
    await openShared(me);
    // Driving a running turn: the lease bar, Stop, Notes and the other person are all there.
    await waitFor(() => expect(screen.getByTestId("cloud-agent-driver").textContent).toBe("You are driving"));
    expect(screen.getByRole("button", { name: "Release" })).toBeTruthy();
    expect(within(composer()).getByRole("button", { name: "Stop" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Notes" })).toBeTruthy();
    expect(await screen.findAllByTestId("session-presence-person")).toHaveLength(1);

    // Alice revokes the share: the runtime tells this connection its role is none.
    await act(async () => runtime.notify("collab.you", { you: { userId: "u-me", role: "none", canApprove: false, listed: true } }));

    const pane = await screen.findByTestId("cloud-access-removed");
    expect(pane.textContent).toContain("Your access to this workspace was removed.");
    expect(within(pane).getByRole("button", { name: "Back" })).toBeTruthy();
    // Nothing of the session stays: no transcript, composer, lease, Stop, Notes, presence or "live" chip.
    expect(screen.queryByTestId("composer")).toBeNull();
    expect(screen.queryByTestId("cloud-agent-lease")).toBeNull();
    expect(screen.queryByRole("button", { name: "Release" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Notes/ })).toBeNull();
    expect(screen.queryByTestId("session-presence")).toBeNull();
    expect(screen.queryByTestId("session-connection")).toBeNull();
    expect(screen.queryByRole("button", { name: "New tab" })).toBeNull();
    expect(screen.queryByText("Fix login redirect")).toBeNull();
    expect(chips()).toEqual(["Not shared"]);
    // The list is read again so the sidebar row follows. The connection stays (it costs nothing and
    // never wakes): nothing is reconnected, and a new share would arrive on it as `collab.you`.
    await waitFor(() => expect(mocks.refreshCatalog).toHaveBeenCalledWith(ORG));
    expect(closed).not.toHaveBeenCalled();
    expect(mocks.workspaceConnection).toHaveBeenCalledTimes(1);
    expect(guard.violations).toEqual([]);

    // Back leaves the session.
    selectCloudSession(KEY);
    fireEvent.click(within(pane).getByRole("button", { name: "Back" }));
    expect(getSessionStore().selectedSessionId).toBeNull();
  });

  it("stops reconnecting when the workspace can no longer be opened at all (made private again)", async () => {
    names();
    setCatalog(shared("viewer"));
    runtime.collab = { you: { ...ME, role: "viewer" }, participants: [], leases: [] };
    const closed = vi.fn();
    mocks.workspaceConnection.mockImplementation(async () => ({ target: { kind: "cloud", organizationId: ORG, workspaceId: WS }, client, activate, close: closed }));
    await openShared({ ...ME, role: "viewer" });
    // The runtime closes the connection; the next `open` answers that the workspace is not there for this person.
    await act(async () => runtime.emit({ state: "reconnecting", attempt: 1, reason: "cloud_workspace_not_found", retryInMs: 250 }));
    expect((await screen.findByTestId("cloud-access-removed")).textContent).toContain("Your access to this workspace was removed.");
    await waitFor(() => expect(closed).toHaveBeenCalled());
    expect(screen.queryByTestId("composer")).toBeNull();
    expect(screen.queryByTestId("session-connection")).toBeNull();
  });

  it("names a workspace gone from this person's list once, and offers no empty menu on its chip", async () => {
    names();
    const item = shared("viewer");
    // A blank project: the workspace, its project and an untitled session all go by one name.
    item.workspace.repositories = [];
    item.workspace.name = "share-demo";
    setCatalog(item);
    const catalogModule = await import("@/lib/cloudCatalog");
    catalogModule.resetCloudCatalog();
    runtime.collab = { you: { ...ME, role: "viewer" }, participants: [], leases: [] };
    await openShared({ ...ME, role: "viewer" });

    // Made private again before this launch ever listed it: there is no name to show.
    mocks.catalog.orgs = { [ORG]: { orgId: ORG, workspaces: [], repositories: null, repositoriesAt: null, quota: null, fetchedAt: 2, source: "live", error: null } };
    await act(async () => runtime.emit({ state: "reconnecting", attempt: 1, reason: "cloud_workspace_not_found", retryInMs: 250 }));
    await screen.findByTestId("cloud-access-removed");
    const crumb = screen.getByTestId("session-breadcrumb");
    // One neutral title, not "Cloud workspace / Cloud workspace".
    expect(screen.getByTestId("session-title").textContent).toBe("Cloud workspace");
    expect(screen.queryByTestId("session-project")).toBeNull();
    expect(crumb.textContent?.match(/Cloud workspace/g)).toHaveLength(1);
    // The chip says where it ran; with nothing to act on it is not a menu.
    const chip = screen.getByTestId("session-location");
    expect(chip.tagName).toBe("SPAN");
    expect(chip.getAttribute("aria-haspopup")).toBeNull();
    fireEvent.click(chip);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.queryByText("Not in the workspace list")).toBeNull();
  });

  it("keeps the names the sidebar last showed for a workspace that left the list", async () => {
    names();
    const item = shared("viewer");
    const catalogModule = await import("@/lib/cloudCatalog");
    catalogModule.resetCloudCatalog();
    await catalogModule.ingestCloudList({ workspaces: [item] }, ORG);
    setCatalog(item);
    runtime.collab = { you: { ...ME, role: "viewer" }, participants: [], leases: [] };
    await openShared({ ...ME, role: "viewer" });
    mocks.catalog.orgs = { [ORG]: { orgId: ORG, workspaces: [], repositories: null, repositoriesAt: null, quota: null, fetchedAt: 2, source: "live", error: null } };
    await act(async () => runtime.emit({ state: "reconnecting", attempt: 1, reason: "cloud_workspace_not_found", retryInMs: 250 }));
    await screen.findByTestId("cloud-access-removed");
    // Project and workspace as this person already saw them; the session's own title is not shown to someone locked out.
    expect(screen.getByTestId("session-project").textContent).toBe("acme/api");
    expect(screen.getByTestId("session-title").textContent).toBe("login-fix");
    expect(screen.getByTestId("session-location").tagName).toBe("SPAN");
    catalogModule.resetCloudCatalog();
  });

  it("keeps a plain network drop as a reconnect, never as lost access", async () => {
    names();
    setCatalog(shared("driver"));
    runtime.collab = { you: ME, participants: [], leases: [{ tabId: "t-1", holderId: "u-me", acquiredAt: 1, expiresAt: Date.now() + 60_000 }] };
    await openShared(ME);
    await waitFor(() => expect(screen.getByTestId("cloud-agent-driver").textContent).toBe("You are driving"));
    await act(async () => runtime.emit({ state: "reconnecting", attempt: 1, reason: "4104 relay restarting", retryInMs: 250 }));
    expect(screen.getByTestId("session-connection").textContent).toBe("Reconnecting…");
    expect(screen.queryByTestId("cloud-access-removed")).toBeNull();
    // While reconnecting the lease bar is gone, and this person is never named as "someone else driving".
    expect(screen.queryByTestId("cloud-agent-lease")).toBeNull();
    expect(screen.queryAllByRole("note").some((note) => /is driving this tab/.test(note.textContent ?? ""))).toBe(false);
  });

  it("shows the lock pane, not the cached transcript, when a revoked person opens the session again", async () => {
    setCatalog(shared("none"));
    cache["t-1"] = { tab: tabInfo({ status: "in_progress" }), events: [ev({ type: "user_message", text: "the secret plan", queued: false })], cursor: null, checkpoint: null, unread: false, completed: false, updatedAt: 1 };
    render(wrap(<CloudHarness />));
    const pane = await screen.findByTestId("cloud-access-removed");
    expect(pane.textContent).toContain("Your access to this workspace was removed.");
    await act(async () => undefined);
    expect(screen.queryByText("the secret plan")).toBeNull();
    expect(screen.queryByTestId("composer")).toBeNull();
    // Named after its workspace: no session title, no "Cloud session".
    expect(screen.getByTitle("login-fix").textContent).toBe("login-fix");
    expect(screen.queryByText("Cloud session")).toBeNull();
    expect(chips()).toEqual(["Not shared"]);
    // Looking never wakes anything, locked or not.
    expect(activate).not.toHaveBeenCalled();
    expect(guard.violations).toEqual([]);
  });

  it("shows an unshared member one lock pane and one chip, with no phantom tab or loading text", async () => {
    setCatalog(shared("none"));
    render(wrap(<CloudHarness />));
    const pane = await screen.findByTestId("cloud-not-shared");
    expect(pane.textContent).toContain("This workspace has not been shared with you");
    expect(within(pane).getByRole("button", { name: "Back" })).toBeTruthy();
    expect(chips()).toEqual(["Not shared"]);
    expect(screen.queryByTestId("session-connection")).toBeNull();
    expect(screen.queryByText("Loading the session…")).toBeNull();
    expect(screen.queryByText(/Add an agent tab/)).toBeNull();
    expect(screen.queryByRole("button", { name: "New tab" })).toBeNull();
    expect(activate).not.toHaveBeenCalled();
    // Connected with role none (the runtime agrees with the list, and hands over no tabs): still the same pane and chip, never "removed".
    runtime.tabs = [];
    await act(async () => runtime.connectShared({ ...ME, role: "none" }));
    expect(screen.getByTestId("cloud-not-shared")).toBeTruthy();
    expect(screen.queryByTestId("cloud-access-removed")).toBeNull();
    expect(chips()).toEqual(["Not shared"]);
    expect(screen.queryByTestId("session-connection")).toBeNull();
  });

  it("opens again within the same connection the moment the workspace is shared again", async () => {
    names();
    setCatalog(shared("viewer"));
    runtime.collab = { you: { ...ME, role: "viewer" }, participants: [], leases: [] };
    await openShared({ ...ME, role: "viewer" });
    await act(async () => runtime.notify("collab.you", { you: { userId: "u-me", role: "none", canApprove: false, listed: true } }));
    await screen.findByTestId("cloud-access-removed");
    await act(async () => becomes("driver"));
    await waitFor(() => expect(screen.queryByTestId("cloud-access-removed")).toBeNull());
    expect(await screen.findByText("Fix login redirect")).toBeTruthy();
    expect(chips()).toEqual(["Driver"]);
    // One connection throughout: nothing was closed or reopened.
    expect(mocks.workspaceConnection).toHaveBeenCalledTimes(1);
  });

  it("after a refused reconnect, only a list asked for after the refusal opens the workspace again", async () => {
    names();
    setCatalog(shared("viewer"));
    runtime.collab = { you: { ...ME, role: "viewer" }, participants: [], leases: [] };
    const view = render(wrap(<CloudHarness />));
    await waitFor(() => expect(mocks.workspaceConnection).toHaveBeenCalled());
    await act(async () => runtime.connectShared({ ...ME, role: "viewer" }));
    await screen.findByText("Fix login redirect");
    await act(async () => runtime.emit({ state: "reconnecting", attempt: 1, reason: "cloud_workspace_not_found", retryInMs: 250 }));
    await screen.findByTestId("cloud-access-removed");
    const before = mocks.workspaceConnection.mock.calls.length;
    // A list that was asked for before the refusal and only answered after it (still "viewer") opens nothing (D8).
    const org = mocks.catalog.orgs[ORG] as { fetchedAt: number; requestedAt?: number };
    org.requestedAt = Date.now() - 60_000;
    org.fetchedAt = Date.now() + 60_000;
    view.rerender(wrap(<CloudHarness />));
    await act(async () => undefined);
    expect(mocks.workspaceConnection.mock.calls.length).toBe(before);
    expect(screen.getByTestId("cloud-access-removed")).toBeTruthy();
    // One asked for after it says driver: the session connects and shows again.
    setCatalog(shared("driver"));
    (mocks.catalog.orgs[ORG] as { requestedAt?: number }).requestedAt = Date.now() + 10_000;
    view.rerender(wrap(<CloudHarness />));
    await waitFor(() => expect(mocks.workspaceConnection.mock.calls.length).toBe(before + 1));
    await waitFor(() => expect(screen.queryByTestId("cloud-access-removed")).toBeNull());
    expect(await screen.findByText("Fix login redirect")).toBeTruthy();
  });

  // Review D1: the list says shared, the runtime's member list has not caught up (or is stale).
  it("checks access instead of saying removed, and never reconnects, while the list and the runtime disagree", async () => {
    names();
    setCatalog(shared("viewer"));
    runtime.collab = { you: { ...ME, role: "none" }, participants: [], leases: [] };
    const view = render(wrap(<CloudHarness />));
    await waitFor(() => expect(mocks.workspaceConnection).toHaveBeenCalled());
    // The first connect ever: the hello says role none, listed.
    await act(async () => runtime.connectShared({ ...ME, role: "none" }));
    const pane = await screen.findByTestId("cloud-access-checking");
    expect(pane.textContent).toContain("Checking access…");
    expect(screen.queryByTestId("cloud-access-removed")).toBeNull();
    expect(screen.queryByText(/was removed/)).toBeNull();
    // Neither chip claims anything while it is being checked.
    expect(chips()).toEqual([]);
    expect(screen.queryByTestId("session-connection")).toBeNull();
    expect(screen.queryByTestId("composer")).toBeNull();

    // Every later list still says viewer: nothing reconnects, nothing flashes.
    for (let i = 1; i <= 5; i++) {
      setCatalog(shared("viewer"));
      Object.assign(mocks.catalog.orgs[ORG] as object, { requestedAt: Date.now() + i * 1_000, fetchedAt: Date.now() + i * 1_000 });
      view.rerender(wrap(<CloudHarness />));
      await act(async () => undefined);
      expect(screen.getByTestId("cloud-access-checking")).toBeTruthy();
    }
    expect(mocks.workspaceConnection).toHaveBeenCalledTimes(1);

    // Past the grace period it says so plainly, still without "removed".
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 60_000);
    view.rerender(wrap(<CloudHarness />));
    expect(screen.getByTestId("cloud-access-checking").getAttribute("data-kind")).toBe("pending");
    expect(screen.getByTestId("cloud-access-checking").textContent).toContain("This workspace has not been shared with you yet");
    expect(screen.queryByTestId("cloud-access-removed")).toBeNull();
    clock.mockRestore();
    expect(mocks.workspaceConnection).toHaveBeenCalledTimes(1);

    // The runtime catches up: the session opens at once, on the same connection.
    await act(async () => becomes("viewer"));
    await waitFor(() => expect(screen.queryByTestId("cloud-access-checking")).toBeNull());
    expect(await screen.findByText("Fix login redirect")).toBeTruthy();
    expect(chips()).toEqual(["View only"]);
    expect(mocks.workspaceConnection).toHaveBeenCalledTimes(1);
  });

  it("keeps reading the list while the lock pane shows, backing off, so a share made meanwhile is seen", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      setCatalog(shared("none"));
      render(wrap(<CloudHarness />));
      await screen.findByTestId("cloud-not-shared");
      mocks.refreshCatalog.mockClear();
      await act(async () => vi.advanceTimersByTimeAsync(5_000));
      expect(mocks.refreshCatalog).toHaveBeenCalledTimes(1);
      await act(async () => vi.advanceTimersByTimeAsync(10_000));
      expect(mocks.refreshCatalog).toHaveBeenCalledTimes(2);
      await act(async () => vi.advanceTimersByTimeAsync(20_000));
      expect(mocks.refreshCatalog).toHaveBeenCalledTimes(3);
      // Capped at 30 s, and only ever a list.
      await act(async () => vi.advanceTimersByTimeAsync(60_000));
      expect(mocks.refreshCatalog).toHaveBeenCalledTimes(5);
      expect(mocks.refreshCatalog).toHaveBeenLastCalledWith(ORG);
      expect(activate).not.toHaveBeenCalled();
      // Leaving the pane stops it.
      cleanup();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(mocks.refreshCatalog).toHaveBeenCalledTimes(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows a viewer exactly one role chip beside a plain connection chip", async () => {
    names();
    setCatalog(shared("viewer"));
    runtime.collab = { you: { ...ME, role: "viewer" }, participants: [], leases: [] };
    await openShared({ ...ME, role: "viewer" });
    expect(chips()).toEqual(["View only"]);
    expect(screen.getByTestId("session-connection").textContent).toBe("Live");
  });

  it("offers the header chip's Stop, Archive and Delete to an admin only, and a viewer the read-only share list", async () => {
    names();
    const viewer = shared("viewer");
    viewer.workspace.you = { role: "viewer", canApprove: false, canManageShares: false };
    setCatalog(viewer);
    runtime.collab = { you: { ...ME, role: "viewer" }, participants: [], leases: [] };
    await openShared({ ...ME, role: "viewer" });
    mouseClick(screen.getByTestId("session-location"));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getAllByRole("menuitem").map((entry) => entry.textContent?.trim())).toEqual([
      "Who has access…2",
      "Only this workspace's creator or an organization owner or admin can stop, archive or delete it",
      // A viewer can read the files, so they can mirror them (PRO-25).
      "Local mirror…",
    ]);
    expect(within(menu).queryByRole("menuitem", { name: /^(Stop|Archive|Delete)/ })).toBeNull();
    cleanup();

    // An admin (a manager, on a manage attachment) keeps all of them, with Share… first.
    resetCloudConnections();
    const admin = shared("manager", true);
    admin.workspace.you = { role: "manager", canApprove: true, canManageShares: true };
    admin.workspace.authority = "manage";
    setCatalog(admin);
    const boss = { userId: "u-me", role: "manager", canApprove: true };
    runtime.collab = { you: boss, participants: [], leases: [] };
    render(wrap(<CloudHarness />));
    await waitFor(() => expect(mocks.workspaceConnection).toHaveBeenCalled());
    await act(async () => runtime.connectShared(boss, "manage"));
    await screen.findByText("Fix login redirect");
    // A manager needs no role chip.
    expect(chips()).toEqual([]);
    mouseClick(screen.getByTestId("session-location"));
    expect(within(await screen.findByRole("menu")).getAllByRole("menuitem").map((entry) => entry.textContent?.trim())).toEqual([
      "Share…2",
      "Sign in to Antigravity…",
      "Stop",
      "Archive… (stops compute, deleted after 30 days)",
      "Delete…",
      "Local mirror…",
      "Ports and previews",
    ]);
  });

  it("shows one loading state while a member's session connects, named after its workspace", async () => {
    setCatalog(shared("viewer"));
    render(wrap(<CloudHarness />));
    await waitFor(() => expect(mocks.workspaceConnection).toHaveBeenCalled());
    await act(async () => runtime.emit({ state: "connecting", attempt: 1 }));
    expect(screen.getByTestId("cloud-session-loading").textContent).toBe("Loading the session…");
    expect(screen.queryByText(/Add an agent tab/)).toBeNull();
    expect(screen.queryByText("Cloud session")).toBeNull();
    expect(screen.getByTitle("login-fix").textContent).toBe("login-fix");
  });

  it("sends an approving driver's setting change with the next message and says so, instead of a refused live configure", async () => {
    names();
    setCatalog(shared("driver", true));
    const me = { ...ME, canApprove: true };
    runtime.collab = { you: me, participants: [], leases: [] };
    await openShared(me);
    expect(screen.queryByTestId("settings-locked")).toBeNull();
    expect(screen.queryByTestId("settings-note")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Plan mode" }));
    // Not the live `session.configure` (it needs manage): the change waits for the next message, and the composer says so.
    expect((await screen.findByTestId("settings-note")).textContent).toBe("Model, effort and mode changes apply with your next message");
    expect(runtime.methods("session.configure")).toEqual([]);
    expect(screen.queryAllByRole("note").some((note) => /forbidden|Could not/.test(note.textContent ?? ""))).toBe(false);
    fireEvent.change(screen.getByLabelText("Prompt"), { target: { value: "plan it first" } });
    fireEvent.click(within(composer()).getByRole("button", { name: "Send" }));
    await waitFor(() => expect(enqueued.find((entry) => entry.kind === "send")?.payload).toEqual({ text: "plan it first", mode: "plan" }));
    await waitFor(() => expect(screen.queryByTestId("settings-note")).toBeNull());
    expect(guard.violations).toEqual([]);
  });

  it("does not promise a setting change to someone who lost approval rights, and sends the message without it", async () => {
    names();
    setCatalog(shared("driver", true));
    const me = { ...ME, canApprove: true };
    runtime.collab = { you: me, participants: [], leases: [] };
    await openShared(me);
    fireEvent.click(screen.getByRole("button", { name: "Plan mode" }));
    expect((await screen.findByTestId("settings-note")).textContent).toBe("Model, effort and mode changes apply with your next message");
    // The grant to approve is taken back before the next message.
    await act(async () => runtime.notify("collab.you", { you: { userId: "u-me", role: "driver", canApprove: false, listed: true } }));
    await waitFor(() => expect(screen.queryByTestId("settings-note")).toBeNull());
    expect(await screen.findByTestId("settings-locked")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Prompt"), { target: { value: "carry on" } });
    fireEvent.click(within(composer()).getByRole("button", { name: "Send" }));
    await waitFor(() => expect(enqueued.find((entry) => entry.kind === "send")?.payload).toEqual({ text: "carry on" }));
    const note = await screen.findByTestId("settings-note");
    expect(note.textContent).toBe("Your model, effort or mode change was not applied: you can no longer approve permissions");
    expect(note.getAttribute("data-warning")).toBe("true");
  });

  it("tells someone who may not approve which command is waiting", async () => {
    names();
    setCatalog(shared("driver"));
    runtime.collab = { you: ME, participants: [], leases: [] };
    runtime.events = [
      ev({ type: "permission_requested", requestId: "req-1", toolUseId: "tool-1", toolName: "Bash", input: { command: "touch /tmp/bob-asked" }, options: [{ id: "allow", label: "Allow", kind: "allow_once" }] } as Payload),
    ];
    runtime.tabs = [tabInfo({ status: "waiting" })];
    render(wrap(<CloudHarness />));
    await waitFor(() => expect(mocks.workspaceConnection).toHaveBeenCalled());
    await act(async () => runtime.connectShared(ME));
    await screen.findByText("Run a command");
    expect((await screen.findByTestId("permission-detail")).textContent).toBe("touch /tmp/bob-asked");
    expect(screen.getByTestId("answer-blocked").textContent).toBe("Waiting for someone who can approve");
  });

  it("marks notes that arrive while the drawer is closed, until it is opened", async () => {
    names();
    setCatalog(shared("driver"));
    runtime.collab = { you: ME, participants: [], leases: [] };
    await openShared(ME);
    expect(screen.queryByTestId("cloud-notes-unread")).toBeNull();
    const note = (id: string, authorId: string) => ({ id, tabId: "t-1", authorId, text: `note ${id}`, createdAt: Number(id.slice(1)) });
    await act(async () => runtime.notify("notes.posted", { note: note("n1", "u-alice") }));
    await act(async () => runtime.notify("notes.posted", { note: note("n2", "u-alice") }));
    // This person's own note is not unread.
    await act(async () => runtime.notify("notes.posted", { note: note("n3", "u-me") }));
    expect(screen.getByTestId("cloud-notes-unread").textContent).toBe("2");
    fireEvent.click(screen.getByRole("button", { name: "Notes, 2 unread" }));
    await screen.findByTestId("cloud-agent-notes");
    expect(screen.queryByTestId("cloud-notes-unread")).toBeNull();
    // Read as they arrive while it is open.
    await act(async () => runtime.notify("notes.posted", { note: note("n4", "u-alice") }));
    expect(screen.queryByTestId("cloud-notes-unread")).toBeNull();
    expect(screen.getAllByTestId("cloud-note")).toHaveLength(4);
  });
});

// #502: a session left open on a workspace that was deleted, here or elsewhere.
describe("a session of a workspace that was deleted", () => {
  const click = (element: HTMLElement) => {
    fireEvent.pointerDown(element, { button: 0, pointerType: "mouse" });
    fireEvent.pointerUp(element, { button: 0, pointerType: "mouse" });
    fireEvent.click(element, { button: 0 });
  };
  /** The list after the delete: the workspace is gone from it. */
  const listedNone = () => {
    mocks.catalog.orgs = { [ORG]: { orgId: ORG, workspaces: [], repositories: null, repositoriesAt: null, quota: null, fetchedAt: Date.now(), requestedAt: Date.now(), source: "live", error: null } };
  };
  /** The sidebar listed it earlier in this launch, so its names and provider are known here. */
  const listedBefore = async () => {
    const catalogModule = await import("@/lib/cloudCatalog");
    catalogModule.resetCloudCatalog();
    await catalogModule.ingestCloudList({ workspaces: [workspaceItem("ready")] }, ORG);
  };
  afterEach(async () => (await import("@/lib/cloudCatalog")).resetCloudCatalog());
  const expectDeletedPane = () => {
    const pane = screen.getByTestId("cloud-workspace-deleted");
    expect(pane.textContent).toContain("This cloud workspace was deleted");
    expect(screen.queryByText("Loading the session…")).toBeNull();
    expect(screen.queryByTestId("session-connection")).toBeNull();
    // Where it ran, as last listed: never "Development runtime".
    expect(screen.getByTestId("session-location").textContent).toContain("Boat");
    expect(screen.getByTestId("session-location").textContent).not.toContain("Development runtime");
    // The panel says the previews ended with the workspace, not that they come back with the connection.
    const panel = screen.getByTestId("cloud-panel-offline");
    expect(panel.textContent).toContain("deleted");
    expect(panel.textContent).not.toMatch(/once it is back|once the workspace is connected/);
    return pane;
  };

  it("says so with a way back after a delete from the header chip, instead of loading for ever", async () => {
    guard.handlers.cloud_workspace_disposition = () => ({
      workspaceId: WS,
      state: "ready",
      provider: "box",
      archivedAt: null,
      deleteAfter: null,
      activeOperation: null,
      runtime: { reporting: true, reportedAt: 1, stale: false, activeTurns: 0, pendingApprovals: 0 },
      attachedClients: 1,
      providerCapabilities: { permanentDelete: true, releaseDisposition: "destroyed" },
      archiveRetentionDays: 30,
      blockers: [],
      removedOnDelete: ["provider-compute", "provider-storage", "workspace-content"],
      runtimeFacts: { available: false },
    });
    await listedBefore();
    guard.handlers.cloud_workspace_delete = () => {
      // The next list no longer has it.
      listedNone();
      return { workspace: { ...workspaceItem("ready").workspace, state: "destroyed" }, operation: { id: "op-d", state: "succeeded", action: "delete" } };
    };
    await openConnected();
    click(screen.getByTestId("session-location"));
    fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Delete…" }));
    const dialog = await screen.findByTestId("cloud-lifecycle-dialog");
    fireEvent.click(within(dialog).getByLabelText("I understand this cannot be undone"));
    const confirm = within(dialog).getByRole("button", { name: "Delete permanently" }) as HTMLButtonElement;
    await waitFor(() => expect(confirm.disabled).toBe(false));
    fireEvent.click(confirm);
    await waitFor(() => expect(guard.calls.map((call) => call.command)).toContain("cloud_workspace_delete"));

    const pane = await screen.findByTestId("cloud-workspace-deleted");
    expectDeletedPane();
    expect(screen.queryByText("Fix login redirect")).toBeNull();
    // Nothing reconnects to a workspace that is gone.
    expect(mocks.workspaceConnection).toHaveBeenCalledTimes(1);

    selectCloudSession(KEY);
    fireEvent.click(within(pane).getByRole("button", { name: "Back" }));
    expect(getSessionStore().selectedSessionId).toBeNull();
  });

  it("says so at once while the list still shows the workspace mid-delete", async () => {
    await listedBefore();
    await openConnected();
    const { noteCloudWorkspaceDeleted } = await import("@/lib/cloudLifecycle");
    // The delete went through here; the list read after it still has the row, its delete running.
    setCatalog({ ...workspaceItem("ready"), latestOperation: { id: "op-d", workspaceId: WS, action: "delete", type: "delete", state: "running", stage: "queued", cancelable: false, createdAt: 1, updatedAt: 2 } } as unknown as CloudWorkspaceListItem);
    await act(async () => {
      noteCloudWorkspaceDeleted(ORG, WS);
      closeCloudConnection({ orgId: ORG, workspaceId: WS });
    });
    await screen.findByTestId("cloud-workspace-deleted");
    expectDeletedPane();
  });

  it("says so when the list's tombstone says it was deleted elsewhere", async () => {
    guard.handlers.cloud_agent_purge_workspace = () => ({ removed: true, unsentCommands: 0, cachedTabs: 1 });
    await listedBefore();
    await openConnected();
    const { purgeTombstones } = await import("@/lib/cloudLifecycle");
    // Someone else deleted it: the next list carries its tombstone and no row.
    listedNone();
    await act(async () => {
      await purgeTombstones([{ id: WS, orgId: ORG, deletedAt: 2 } as never], new Map([[WS, "login-fix"]]));
    });
    await screen.findByTestId("cloud-workspace-deleted");
    expectDeletedPane();
  });

  it("A10: renders the header chat switcher for a cloud session with multiple chats and switches between them", async () => {
    await openConnected();
    runtime.tabs = [
      tabInfo({ tabId: "t-1", harness: "claude", title: "Claude chat" }),
      tabInfo({ tabId: "t-2", harness: "antigravity", title: "Antigravity chat" }),
    ];
    await act(async () => runtime.notify("session.tabs", { tabs: runtime.tabs }));

    const trigger = await screen.findByTestId("chat-tab-menu-trigger");
    expect(trigger.textContent).toContain("1/2");
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(trigger);

    const antigravityOption = await screen.findByRole("menuitem", { name: /Antigravity chat/i });
    fireEvent.click(antigravityOption);

    await waitFor(() => {
      expect(screen.getByTestId("chat-tab-menu-trigger").textContent).toContain("2/2");
    });
  });
});

describe("cloud reliability UI (S10 & S13)", () => {
  it("shows Couldn't read the repository with a Retry button when git.repositories fails and recovers on Retry (S13)", async () => {
    let failRepos = true;
    const origAnswer = (runtime as unknown as { answer: (frame: RpcWireRequest) => unknown }).answer.bind(runtime);
    (runtime as unknown as { answer: (frame: RpcWireRequest) => unknown }).answer = (frame: RpcWireRequest) => {
      if (frame.method === "git.repositories" && failRepos) {
        return { id: frame.id, ok: false, error: { code: "internal", message: "git failed" } };
      }
      return origAnswer(frame);
    };

    await openConnected();
    const alert = await screen.findByTestId("panel-repositories-error");
    expect(alert.getAttribute("role")).toBe("alert");
    expect(alert.textContent).toContain("Couldn't read the repository");

    failRepos = false;
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByTestId("panel-repositories-error")).toBeNull());
    expect(runtime.methods("git.repositories").length).toBeGreaterThanOrEqual(2);
  });

  it("shows an expired-decision note on a still-pending cloud approval while keeping Allow enabled, and clears once re-sent (S10)", async () => {
    outbox = [{
      clientCommandId: "cmd-exp-1",
      tabId: "t-1",
      kind: "permission-decision",
      text: null,
      requestId: "req-exp-1",
      state: "expired",
      wake: null,
      createdAt: 1,
      updatedAt: 2,
    }];
    runtime.events = [
      ev({
        type: "permission_requested",
        requestId: "req-exp-1",
        toolUseId: "tool-1",
        toolName: "Bash",
        input: { command: "echo retry" },
        options: [
          { id: "allow", label: "Allow", kind: "allow_once" },
          { id: "deny", label: "Deny", kind: "deny" },
        ],
      } as Payload),
    ];
    runtime.tabs = [tabInfo({ status: "waiting" })];

    render(wrap(<CloudHarness />));
    await waitFor(() => expect(mocks.workspaceConnection).toHaveBeenCalled());
    await act(async () => runtime.connect());
    await screen.findByText("Run a command");
    const note = await screen.findByTestId("expired-decision-note");
    expect(note.textContent).toContain("Your answer didn't reach the workspace");

    const allow = screen.getByRole("button", { name: /^Allow/ }) as HTMLButtonElement;
    expect(allow.disabled).toBe(false);
    fireEvent.click(allow);

    await waitFor(() => expect(enqueued.some((entry) => entry.kind === "permission-decision" && entry.payload.requestId === "req-exp-1")).toBe(true));
    await waitFor(() => expect(screen.queryByTestId("expired-decision-note")).toBeNull());
  });
});
