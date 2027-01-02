import { configureCloudReadMarkers, reconcileCloudReadMarker } from "./cloudReadMarkers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent, Payload } from "@/types/events";
import { WorkspaceRpcError, type AgentTabInfo, type WorkspaceConnectionState, type WorkspaceRpcClient } from "@terminalx/portable/workspace";
import { CLOUD_FILES_NEED_CONNECTION, CLOUD_FILES_OLD_RUNTIME } from "@/lib/cloudComposer";
import type { CachedTab, Checkpoint, OutboxEntry } from "@/lib/cloudAgentApi";

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@/lib/notify", () => ({ noteStatusChange: vi.fn() }));

import {
  applyLiveTab,
  applyLiveTabs,
  dropCloudAgents,
  changeCloudFollowUp,
  changesFollowUps,
  cloudTabMovedOn,
  FOLLOW_UPS_OLD_RUNTIME,
  FOLLOW_UPS_OLD_SERVICE,
  settledStatus,
  attachCloudAgentTab,
  configureCloudAgentTab,
  configuresLive,
  decideCloudAgent,
  decisionFor,
  DEV_SCOPE_NOTICE,
  discardPendingConfig,
  errorText,
  EXPIRED_DECISION_NOTE,
  expiredDecisionFor,
  flushCloudAgentCache,
  followCloudAgentTab,
  getCloudAgents,
  hasExpiredDecision,
  isDeciding,
  loadCloudAgents,
  markCloudAgentsOffline,
  markCloudAgentRead,
  markCloudAgentUnread,
  setCloudAgentsAccess,
  setViewing,
  syncLiveTabs,
  watchLiveTabs,
  denyCloudAgentsWorkspace,
  readCloudAgentTab,
  reconcileCloudAgents,
  refreshFromCheckpoint,
  resetCloudAgents,
  SAVE_DEBOUNCE_MS,
  sendAgain,
  SEND_AGAIN_IMAGES_GONE,
  sendToCloudAgent,
  setCloudAgentAccount,
  steerCloudAgent,
  stopCloudAgent,
  POLL_MAX_MS,
} from "./cloudAgents";
import { getTabLog, mergeTabEvents, subscribeTabLog } from "./agentEvents";
import { getDraft, setDraft } from "./drafts";
import { armRemoteSessionAutoResume, getRemoteSessionAutoResume } from "./sessionAutoResume";
import { buildTranscript } from "./transcript";
import { projectCloudSessions } from "./cloudDashboard";
import { bucketSessions } from "./dashboard";
import type { CloudWorkspaceListItem } from "./api";

const scope = { organizationId: "org-1", workspaceId: "ws-1" };

/** The real dashboard projection, with only the desktop cache available. */
function stoppedDashboard() {
  const item = {
    workspace: { id: scope.workspaceId, orgId: scope.organizationId, name: "Stopped workspace", provider: "box", state: "suspended", accessMode: "organization", createdAt: 1, updatedAt: 10, releaseDisposition: null },
    latestOperation: null,
  } as CloudWorkspaceListItem;
  return bucketSessions(projectCloudSessions({
    orgs: [{ id: scope.organizationId, name: "Acme" }],
    catalog: { createMemory: {}, orgs: { [scope.organizationId]: {
      orgId: scope.organizationId, workspaces: [item], repositories: null, repositoriesAt: null,
      quota: null, fetchedAt: 1, source: "cache", error: null, sessions: {},
    } } },
    liveSessions: () => null,
    agentTabs: () => getCloudAgents(scope).tabs,
    connected: () => false,
  }));
}

const tabInfo = (fields: Partial<AgentTabInfo> = {}): AgentTabInfo => ({
  sessionId: "s-1",
  tabId: "t-1",
  title: null,
  harness: "claude",
  model: "",
  effort: null,
  permissionMode: "manual",
  status: "idle",
  process: "running",
  pendingPermissions: [],
  followUps: [],
  lastSeq: 0,
  created: "2026-09-29T00:00:00Z",
  modified: "2026-09-29T00:00:00Z",
  ...fields,
});

const ev = (seq: number, payload: Payload, sessionId = "s-1", tabId = "t-1"): AgentEvent => ({
  id: `${tabId}-e${seq}`,
  seq,
  sessionId,
  tabId,
  harness: "claude",
  ts: "2026-09-29T00:00:00Z",
  payload,
});

/** The Rust side of the mailbox, cache and checkpoints, as the spec describes it. */
class FakeBackend {
  calls: { cmd: string; args: Record<string, unknown> }[] = [];
  cache: Record<string, CachedTab> = {};
  metas: { tabId: string; epoch: number; version: number }[] = [];
  checkpoints: Record<string, Checkpoint> = {};
  outbox: OutboxEntry[] = [];
  /** What the next syncs report, one list per call. */
  syncs: OutboxEntry[][] = [];
  next = 0;

  handle = async (cmd: string, args: Record<string, unknown> = {}) => {
    this.calls.push({ cmd, args });
    switch (cmd) {
      case "cloud_agent_cache_load":
        return { tabs: this.cache };
      case "cloud_agent_cache_save":
        if (args.entry) this.cache[String(args.tabId)] = args.entry as CachedTab;
        else delete this.cache[String(args.tabId)];
        return undefined;
      case "cloud_agent_outbox":
        return this.outbox;
      case "cloud_agent_checkpoints":
        return this.metas;
      case "cloud_agent_checkpoint": {
        const found = this.checkpoints[String(args.tabId)];
        if (!found) return null;
        const after = args.afterEpoch == null ? null : { epoch: Number(args.afterEpoch), version: Number(args.afterVersion) };
        if (after && !(found.epoch > after.epoch || (found.epoch === after.epoch && found.version > after.version))) return null;
        return found;
      }
      case "cloud_agent_enqueue": {
        const payload = args.payload as Record<string, unknown>;
        const entry: OutboxEntry = {
          clientCommandId: `cmd-${++this.next}`,
          tabId: String(args.tabId),
          kind: args.kind as OutboxEntry["kind"],
          text: (payload.text as string) ?? null,
          ...(Array.isArray(payload.images) && payload.images.length ? { images: payload.images.length } : {}),
          ...(Array.isArray(payload.files) && payload.files.length ? { files: payload.files.length } : {}),
          requestId: (payload.requestId as string) ?? null,
          state: "queued",
          wake: "not-needed",
          createdAt: this.next,
          updatedAt: this.next,
        };
        this.outbox.push(entry);
        return entry;
      }
      case "cloud_agent_outbox_sync":
        return this.syncs.shift() ?? this.outbox;
      default:
        throw new Error(`unexpected ${cmd}`);
    }
  };

  count(cmd: string) {
    return this.calls.filter((call) => call.cmd === cmd).length;
  }
}

let backend: FakeBackend;

function fakeClient(connected = true, connection: Record<string, unknown> = {}) {
  const states = new Set<(state: WorkspaceConnectionState) => void>();
  const now = () => client.connection as unknown as WorkspaceConnectionState;
  const client = {
    // A manage attachment unless a test says who is behind the connection.
    connection: { state: connected ? "connected" : "suspended", authority: "manage", ...connection },
    subscribeSession: vi.fn(async (_s: string, _t: string, _on: (event: unknown) => void, options?: Record<string, unknown>) => {
      (options as { onReplayed?: () => void } | undefined)?.onReplayed?.();
      return () => undefined;
    }),
    nudgeMailbox: vi.fn(async () => undefined),
    markAgentTabRead: vi.fn(async () => undefined),
    configureAgentTab: vi.fn(async (params: Record<string, unknown>) => tabInfo({ model: String(params.model ?? "") })),
    listAgentTabs: vi.fn(async () => [] as AgentTabInfo[]),
    onNotification: vi.fn((_listener: (notification: { event: string; params: unknown }) => void) => () => undefined),
    // What the runtime granted: `connection.capabilities`, none unless a test says so.
    hasCapability: (capability: string) => ((client.connection as { capabilities?: string[] }).capabilities ?? []).includes(capability),
    // As the workspace client does: the state now, then every change.
    onState: vi.fn((listener: (state: WorkspaceConnectionState) => void): (() => void) => {
      states.add(listener);
      listener(now());
      return () => void states.delete(listener);
    }),
    /** The connection drops or comes back. */
    moveTo: (state: string): void => {
      client.connection = { ...client.connection, state };
      for (const listener of [...states]) listener(now());
    },
  };
  return client as typeof client & WorkspaceRpcClient;
}

beforeEach(() => {
  backend = new FakeBackend();
  mocks.invoke.mockReset();
  mocks.invoke.mockImplementation((cmd: string, args?: Record<string, unknown>) => backend.handle(cmd, args));
});

afterEach(() => {
  resetCloudAgents();
  configureCloudReadMarkers(null, null);
  vi.useRealTimers();
});

describe("cloud agent tabs store", () => {
  it("migrates a read legacy cache in a stopped workspace to Done without waking it", async () => {
    backend.cache["t-1"] = {
      tab: tabInfo({ lastSeq: 3 }),
      events: [
        ev(1, { type: "user_message", text: "hi", queued: false }),
        ev(2, { type: "assistant_text", text: "hello" }),
        ev(3, { type: "turn_completed", status: "ok", authFailed: false }),
      ],
      cursor: null, checkpoint: null, unread: false, completed: true, updatedAt: 1,
    };
    await loadCloudAgents(scope);
    expect(stoppedDashboard().done.map((session) => session.sessionId)).toEqual(["s-1"]);
    expect(stoppedDashboard()["not-started"]).toEqual([]);
    expect(getCloudAgents(scope).tabs[0].info.lastMessageAt).toBeUndefined();
    await flushCloudAgentCache(scope);
    expect(backend.cache["t-1"].tab.hasMessages).toBe(true);
    expect(backend.calls.every(({ cmd }) => ["cloud_agent_cache_load", "cloud_agent_outbox", "cloud_agent_checkpoints", "cloud_agent_cache_save"].includes(cmd))).toBe(true);
    resetCloudAgents();
    await loadCloudAgents(scope);
    expect(stoppedDashboard().done).toHaveLength(1);
  });

  it.each<Payload>([
    { type: "user_message", text: "", images: [{ url: "/image.png" }], queued: false },
    { type: "assistant_text", text: "Legacy reply" },
    { type: "turn_completed", status: "ok", authFailed: false, finalText: "Legacy final reply" },
    { type: "delta", delta: "text_delta", block: { messageId: "reply", index: 0 }, text: "Legacy stream" },
  ])("derives presence from an old checkpoint's $type message and retains it after trimming", async (payload) => {
    backend.metas = [{ tabId: "t-1", epoch: 1, version: 1 }];
    backend.checkpoints["t-1"] = { epoch: 1, version: 1, projection: {
      ...tabInfo(), v: 1, events: [ev(1, payload), ...Array.from({ length: 2000 }, (_, i) => ev(i + 2, { type: "settings_changed", model: "legacy-model" }))],
      truncated: true, followUps: [], updatedAt: 10,
    } };
    await loadCloudAgents(scope);
    expect(await refreshFromCheckpoint(scope, "t-1")).toBe(true);
    expect(stoppedDashboard().done).toHaveLength(1);
    await flushCloudAgentCache(scope);
    expect(backend.cache["t-1"].events).toHaveLength(2000);
    expect(backend.cache["t-1"].events.every((event) => event.payload.type === "settings_changed")).toBe(true);
    expect(backend.cache["t-1"].tab.hasMessages).toBe(true);
    expect(backend.cache["t-1"].tab.lastMessageAt).toBeUndefined();
    resetCloudAgents();
    await loadCloudAgents(scope);
    expect(stoppedDashboard().done).toHaveLength(1);
  });

  it("does not mistake metadata, subagent messages, or another conversation for a started chat", async () => {
    backend.cache["t-1"] = {
      tab: tabInfo(),
      events: [
        ev(1, { type: "settings_changed", model: "configured" }),
        ev(2, { type: "assistant_text", text: "" }),
        ev(3, { type: "turn_completed", status: "ok", authFailed: false }),
        { ...ev(4, { type: "assistant_text", text: "Child reply" }), subagent: { id: "child" } },
        ev(5, { type: "user_message", text: "Elsewhere", queued: false }, "other-session"),
        ev(6, { type: "user_message", text: "Another tab", queued: false }, "s-1", "other-tab"),
      ],
      cursor: null, checkpoint: null, unread: false, completed: false, updatedAt: 1,
    };
    await loadCloudAgents(scope);
    expect(stoppedDashboard().done).toEqual([]);
    expect(stoppedDashboard()["not-started"]).toHaveLength(1);
    expect(getCloudAgents(scope).tabs[0].info.hasMessages).toBeUndefined();
  });

  it("retains cached presence and messages when an older runtime lists the tab before replaying it", async () => {
    const events = [ev(1, { type: "user_message", text: "Legacy prompt", queued: false })];
    backend.cache["t-1"] = { tab: tabInfo(), events, cursor: null, checkpoint: null, unread: false, completed: true, updatedAt: 1 };
    const loading = loadCloudAgents(scope);
    applyLiveTabs(scope, [tabInfo({ lastSeq: 1 })]);
    await loading;
    expect(getCloudAgents(scope).tabs[0].info.hasMessages).toBe(true);
    applyLiveTabs(scope, [tabInfo({ lastSeq: 1 })]);
    await flushCloudAgentCache(scope);
    expect(backend.cache["t-1"].tab.hasMessages).toBe(true);
    expect(backend.cache["t-1"].events).toEqual(events);
  });

  it("keeps a closed tab's conversation while the chat that goes on from it shows it, and no longer than its session", async () => {
    applyLiveTabs(scope, [tabInfo({ lastSeq: 1 }), tabInfo({ tabId: "t-2", lastSeq: 1 })]);
    const said = [ev(1, { type: "user_message", text: "hi", queued: false })];
    mergeTabEvents("s-1", "t-1", said);
    const stop = subscribeTabLog("s-1", "t-1", () => {});
    applyLiveTabs(scope, [tabInfo({ tabId: "t-2", lastSeq: 1 })]);
    expect(getCloudAgents(scope).tabs.map((tab) => tab.tabId)).toEqual(["t-2"]);
    expect(getTabLog("s-1", "t-1").events).toEqual(said);
    // The session itself is gone from here, so nothing of it stays, shown or not.
    mergeTabEvents("s-1", "t-2", [ev(1, { type: "user_message", text: "more", queued: false }, "s-1", "t-2")]);
    const other = subscribeTabLog("s-1", "t-2", () => {});
    applyLiveTabs(scope, []);
    expect(getTabLog("s-1", "t-2").events).toEqual([]);
    expect(getTabLog("s-1", "t-1").events).toEqual([]);
    stop();
    other();
  });

  it.each([["signing out", () => resetCloudAgents()], ["deleting the VM", () => dropCloudAgents(scope)]])("%s clears a closed tab's conversation that is still on screen", (_, leave) => {
    applyLiveTabs(scope, [tabInfo({ lastSeq: 1 }), tabInfo({ tabId: "t-2", lastSeq: 1 })]);
    mergeTabEvents("s-1", "t-1", [ev(1, { type: "user_message", text: "hi", queued: false })]);
    const stop = subscribeTabLog("s-1", "t-1", () => {});
    applyLiveTabs(scope, [tabInfo({ tabId: "t-2", lastSeq: 1 })]);
    expect(getTabLog("s-1", "t-1").events).toHaveLength(1);
    leave();
    expect(getTabLog("s-1", "t-1").events).toEqual([]);
    stop();
  });

  it("opens a tab from the cache, then a newer checkpoint, and never reads a checkpoint once it streams live", async () => {
    backend.cache["t-1"] = {
      tab: tabInfo(),
      events: [ev(1, { type: "user_message", text: "hi", queued: false }), ev(2, { type: "assistant_text", text: "hello" })],
      cursor: "7:2",
      checkpoint: { epoch: 7, version: 3 },
      unread: false,
      completed: false,
      updatedAt: 1,
    };
    backend.checkpoints["t-1"] = {
      epoch: 7,
      version: 5,
      projection: {
        v: 1,
        sessionId: "s-1",
        tabId: "t-1",
        title: "Fix the build",
        harness: "claude",
        model: "opus",
        effort: null,
        permissionMode: "manual",
        status: "completed",
        process: "exited",
        events: [ev(2, { type: "assistant_text", text: "hello" }), ev(3, { type: "user_message", text: "more", queued: false }), ev(4, { type: "assistant_text", text: "done" })],
        truncated: true,
        followUps: [],
        updatedAt: 10,
        created: "2026-10-01T00:00:00Z",
        lastMessageAt: "2026-10-03T00:00:00Z",
        sessionCreated: "2026-09-01T00:00:00Z",
        sessionLastMessageAt: "2026-10-04T00:00:00Z",
      },
    };
    await loadCloudAgents(scope);
    expect(backend.calls.map((c) => c.cmd)).toEqual(["cloud_agent_cache_load", "cloud_agent_outbox", "cloud_agent_checkpoints"]);
    expect(getTabLog("s-1", "t-1").events.map((e) => e.seq)).toEqual([1, 2]);

    expect(await refreshFromCheckpoint(scope, "t-1")).toBe(true);
    expect(backend.calls.at(-1)).toMatchObject({ cmd: "cloud_agent_checkpoint", args: { tabId: "t-1", afterEpoch: 7, afterVersion: 3 } });
    expect(getTabLog("s-1", "t-1").events.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
    const tab = getCloudAgents(scope).tabs[0]!;
    expect(tab.info).toMatchObject({ title: "Fix the build", status: "completed", process: "exited",
      created: "2026-10-01T00:00:00Z", lastMessageAt: "2026-10-03T00:00:00Z",
      sessionCreated: "2026-09-01T00:00:00Z", sessionLastMessageAt: "2026-10-04T00:00:00Z",
    });
    expect(tab.unread).toBe(true);
    expect(tab.checkpoint).toEqual({ epoch: 7, version: 5 });
    // The same checkpoint again is not newer: nothing changes.
    expect(await refreshFromCheckpoint(scope, "t-1")).toBe(false);

    const client = fakeClient();
    await attachCloudAgentTab(scope, "t-1", client);
    expect(client.subscribeSession).toHaveBeenCalledWith("s-1", "t-1", expect.any(Function), expect.objectContaining({ sinceCursor: "7:2" }));
    const reads = backend.count("cloud_agent_checkpoint");
    expect(await refreshFromCheckpoint(scope, "t-1")).toBe(false);
    expect(backend.count("cloud_agent_checkpoint")).toBe(reads);
  });

  it("knows when a second person's tab has not been read yet, and takes the checkpoint while the live replay is slow", async () => {
    // Someone else's tab, new to this desktop: the runtime lists it with 4 events, nothing cached here.
    applyLiveTabs(scope, [tabInfo({ lastSeq: 4 })]);
    expect(getCloudAgents(scope).tabs[0]!.historyRead).toBe(false);
    backend.checkpoints["t-1"] = {
      epoch: 1,
      version: 1,
      projection: { v: 1, sessionId: "s-1", tabId: "t-1", title: null, harness: "claude", model: "", effort: null, permissionMode: "manual", status: "idle", process: "running", events: [ev(1, { type: "user_message", text: "hi", queued: false }), ev(2, { type: "assistant_text", text: "hello" })], truncated: false, followUps: [], updatedAt: 1 },
    };
    // The checkpoint read starts as the tab opens; the live attach lands before it answers, and its replay never comes.
    let replay: () => void = () => undefined;
    const client = fakeClient();
    client.subscribeSession.mockImplementation(() => new Promise((resolve) => { replay = () => resolve(() => undefined); }));
    const read = refreshFromCheckpoint(scope, "t-1");
    void attachCloudAgentTab(scope, "t-1", client);
    expect(await read).toBe(true);
    expect(getTabLog("s-1", "t-1").events.map((e) => e.seq)).toEqual([1, 2]);
    expect(getCloudAgents(scope).tabs[0]!.historyRead).toBe(true);
    replay();
  });

  it("is read once the live replay is merged, and a tab with no events has nothing to wait for", async () => {
    applyLiveTabs(scope, [tabInfo({ lastSeq: 3 }), tabInfo({ tabId: "t-2", sessionId: "s-2", lastSeq: 0 })]);
    const [busy, empty] = getCloudAgents(scope).tabs;
    expect([busy!.historyRead, empty!.historyRead]).toEqual([false, true]);
    await attachCloudAgentTab(scope, "t-1", fakeClient());
    expect(getCloudAgents(scope).tabs[0]!.historyRead).toBe(true);
  });

  it("reads another tab's conversation from what was saved, then live, without a second feed or a wake", async () => {
    applyLiveTabs(scope, [tabInfo({ lastSeq: 4 })]);
    const client = fakeClient();
    const unsubscribe = vi.fn();
    client.subscribeSession.mockImplementation(async (_s, _t, _on, options) => {
      (options as { onReplayed?: () => void } | undefined)?.onReplayed?.();
      return unsubscribe;
    });
    const stop = readCloudAgentTab(scope, "t-1", client);
    await vi.waitFor(() => expect(client.subscribeSession).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(getCloudAgents(scope).tabs[0]!.historyRead).toBe(true));
    // Reading is not looking at it: nothing is marked as read on the runtime.
    expect(client.markAgentTabRead).not.toHaveBeenCalled();
    // It is live already, so another reader adds no feed.
    const second = readCloudAgentTab(scope, "t-1", client);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(client.subscribeSession).toHaveBeenCalledOnce();
    second();
    expect(unsubscribe).not.toHaveBeenCalled();
    stop();
    expect(unsubscribe).toHaveBeenCalledOnce();
    // A stopped workspace is read from its checkpoint only.
    const asleep = fakeClient(false);
    const reads = backend.count("cloud_agent_checkpoint");
    readCloudAgentTab(scope, "t-1", asleep)();
    await vi.waitFor(() => expect(backend.count("cloud_agent_checkpoint")).toBe(reads + 1));
    expect(asleep.subscribeSession).not.toHaveBeenCalled();
  });

  describe("a chat closed before this desktop looked", () => {
    const said = [ev(1, { type: "user_message", text: "hi", queued: false }), ev(2, { type: "assistant_text", text: "hello" })];
    /** The runtime answers with what it kept of the closed tab, after the cursor it is given, and says when that is all. */
    const keeping = () => {
      const client = fakeClient();
      const unsubscribe = vi.fn();
      client.subscribeSession.mockImplementation(async (_session, _tab, on, options) => {
        const { sinceCursor, onReplayed } = (options ?? {}) as { sinceCursor?: string; onReplayed?: () => void };
        for (const event of said) if (event.seq > Number(sinceCursor?.split(":")[1] ?? 0)) on(event);
        onReplayed?.();
        return unsubscribe;
      });
      return { client, unsubscribe };
    };

    it("is read once from the runtime, for the chat of the same session that goes on from it", async () => {
      const { client, unsubscribe } = keeping();
      // Asked before the runtime has said which tabs it has: an open one is never taken for closed.
      const stop = readCloudAgentTab(scope, "t-1", client, "s-1");
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(client.subscribeSession).not.toHaveBeenCalled();
      applyLiveTabs(scope, [tabInfo({ tabId: "t-2", lastSeq: 1 })]);
      await vi.waitFor(() => expect(getTabLog("s-1", "t-1").events).toEqual(said));
      expect(client.subscribeSession.mock.calls.map(([session, tab]) => [session, tab])).toEqual([["s-1", "t-1"]]);
      // Nothing more comes of a closed chat, so nothing is left listening, and it is not a tab again.
      await vi.waitFor(() => expect(unsubscribe).toHaveBeenCalledOnce());
      expect(getCloudAgents(scope).tabs.map((tab) => tab.tabId)).toEqual(["t-2"]);
      stop();
      expect(unsubscribe).toHaveBeenCalledOnce();
      // It goes with its session, as one closed here does.
      applyLiveTabs(scope, []);
      expect(getTabLog("s-1", "t-1").events).toEqual([]);
    });

    it("is read whole, once, when only the end of it was saved here before it was closed elsewhere", async () => {
      backend.cache["t-1"] = { tab: tabInfo({ lastSeq: 2 }), events: [said[1]!], cursor: "1:2", checkpoint: null, unread: false, completed: true, updatedAt: 1 };
      await loadCloudAgents(scope);
      const shown = subscribeTabLog("s-1", "t-1", () => {});
      const { client } = keeping();
      readCloudAgentTab(scope, "t-1", client, "s-1");
      await new Promise((resolve) => setTimeout(resolve, 0));
      applyLiveTabs(scope, [tabInfo({ tabId: "t-2", lastSeq: 1 })]);
      await vi.waitFor(() => expect(getTabLog("s-1", "t-1").events).toEqual(said));
      // The chat is opened again: what was read is all there is.
      readCloudAgentTab(scope, "t-1", client, "s-1");
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(client.subscribeSession).toHaveBeenCalledOnce();
      shown();
    });

    it("is not kept once the reader has left, the account has, or the runtime no longer has it", async () => {
      const left = keeping();
      applyLiveTabs(scope, [tabInfo({ tabId: "t-2", lastSeq: 1 })]);
      readCloudAgentTab(scope, "t-1", left.client, "s-1")();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(getTabLog("s-1", "t-1").events).toEqual([]);

      const late = fakeClient();
      let answer!: () => void;
      late.subscribeSession.mockImplementation((_session, _tab, on, options) => new Promise((resolve) => {
        answer = () => { for (const event of said) on(event); (options as { onReplayed?: () => void }).onReplayed?.(); resolve(() => undefined); };
      }));
      readCloudAgentTab(scope, "t-1", late, "s-1");
      await vi.waitFor(() => expect(late.subscribeSession).toHaveBeenCalledOnce());
      resetCloudAgents();
      answer();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(getTabLog("s-1", "t-1").events).toEqual([]);

      applyLiveTabs(scope, [tabInfo({ tabId: "t-2", lastSeq: 1 })]);
      const older = fakeClient();
      older.subscribeSession.mockRejectedValue(new Error("no such tab"));
      readCloudAgentTab(scope, "t-1", older, "s-1");
      await vi.waitFor(() => expect(older.subscribeSession).toHaveBeenCalledOnce());
      expect(getTabLog("s-1", "t-1").events).toEqual([]);
    });
  });

  it("shares one feed between a tab and the chat that goes on from it, until neither needs it", async () => {
    applyLiveTabs(scope, [tabInfo()]);
    const client = fakeClient();
    const unsubscribe = vi.fn();
    client.subscribeSession.mockResolvedValue(unsubscribe);
    const stopReading = readCloudAgentTab(scope, "t-1", client);
    await vi.waitFor(() => expect(client.subscribeSession).toHaveBeenCalledOnce());
    // The earlier tab is opened itself: a second feed would write its streamed text twice.
    const stopShowing = await followCloudAgentTab(scope, "t-1", client);
    expect(client.subscribeSession).toHaveBeenCalledOnce();
    // The chat that read it closes: the tab still shown keeps its feed.
    stopReading();
    expect(unsubscribe).not.toHaveBeenCalled();
    stopShowing();
    expect(unsubscribe).toHaveBeenCalledOnce();
    // Leaving twice ends nothing else, and the next one starts afresh, at once.
    stopShowing();
    await followCloudAgentTab(scope, "t-1", client);
    expect(client.subscribeSession).toHaveBeenCalledTimes(2);
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it("tries again after a feed that could not start", async () => {
    applyLiveTabs(scope, [tabInfo()]);
    const client = fakeClient();
    client.subscribeSession.mockRejectedValueOnce(new Error("no answer"));
    await expect(followCloudAgentTab(scope, "t-1", client)).rejects.toThrow("no answer");
    await followCloudAgentTab(scope, "t-1", client);
    expect(client.subscribeSession).toHaveBeenCalledTimes(2);
  });

  it("attaches a tab opened before its session was known as soon as it is", async () => {
    const client = fakeClient();
    const stop = await attachCloudAgentTab(scope, "t-1", client);
    expect(client.subscribeSession).not.toHaveBeenCalled();
    applyLiveTabs(scope, [tabInfo()]);
    await vi.waitFor(() => expect(client.subscribeSession).toHaveBeenCalledWith("s-1", "t-1", expect.any(Function), expect.anything()));
    stop();
    // Stopped before it was known: no attach follows.
    resetCloudAgents();
    const later = fakeClient();
    (await attachCloudAgentTab(scope, "t-1", later))();
    applyLiveTabs(scope, [tabInfo()]);
    await Promise.resolve();
    expect(later.subscribeSession).not.toHaveBeenCalled();
  });

  it("never shows an agent that cannot sign in as working (PRO-78)", async () => {
    const signIn = { provider: "claude", state: "not-connected" };
    applyLiveTabs(scope, [tabInfo({ status: "in_progress", signIn })]);
    expect(getCloudAgents(scope).tabs[0]!.info).toMatchObject({ status: "idle", signIn });
    // A status event from the stream says "in progress" too: the prompt went to a sign-in screen.
    const client = fakeClient();
    await attachCloudAgentTab(scope, "t-1", client);
    const { onStatus } = client.subscribeSession.mock.calls[0]![3] as { onStatus: (change: { status: string }) => void };
    onStatus({ status: "in_progress" });
    expect(getCloudAgents(scope).tabs[0]!.info.status).toBe("idle");
    // Once the login is connected the same reports mean what they say.
    applyLiveTabs(scope, [tabInfo({ status: "in_progress" })]);
    expect(getCloudAgents(scope).tabs[0]!.info.status).toBe("in_progress");
    expect(settledStatus({ signIn }, "waiting")).toBe("waiting");
  });

  it("merges a live replay that overlaps the cache by seq instead of duplicating it", async () => {
    applyLiveTabs(scope, [tabInfo()]);
    const client = fakeClient();
    await attachCloudAgentTab(scope, "t-1", client);
    const onEvent = client.subscribeSession.mock.calls[0]![2];
    const onCursor = (client.subscribeSession.mock.calls[0]![3] as { onCursor: (cursor?: string) => void }).onCursor;
    for (const seq of [1, 2, 1, 2, 3]) onEvent(ev(seq, { type: "assistant_text", text: `line ${seq}` }));
    onCursor("8:3");
    expect(getTabLog("s-1", "t-1").events.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(getCloudAgents(scope).tabs[0]!.cursor).toBe("8:3");
  });

  describe("the text of an answer still being written", () => {
    const block = { messageId: "m1", index: 0 };
    const piece = (seq: number, text: string) => ev(seq, { type: "delta", delta: "text_delta", block, text });
    const live = (seq: number, text: string) => ({ seq, blocks: [{ block, kind: "text", text }] });
    const texts = () => getTabLog("s-1", "t-1").stream.map((shown) => shown.text);
    type Replayed = { onReplayed: (live?: unknown) => void };

    it("is shown to a window that joins, with the pieces that came during the read", async () => {
      applyLiveTabs(scope, [tabInfo()]);
      const client = fakeClient();
      client.subscribeSession.mockImplementation(async (_s, _t, on, options) => {
        for (const seq of [7, 8, 9]) on(piece(seq, `${seq} `));
        (options as Replayed).onReplayed(live(8, "begin 7 8 "));
        on(piece(8, "8 "));
        on(piece(10, "10"));
        return () => undefined;
      });
      const stop = await attachCloudAgentTab(scope, "t-1", client);
      expect(texts()).toEqual(["begin 7 8 9 10"]);
      stop();
    });

    it("is replaced, not added to, when the connection comes back", async () => {
      applyLiveTabs(scope, [tabInfo()]);
      const client = fakeClient();
      const stop = await attachCloudAgentTab(scope, "t-1", client);
      const [, , on, options] = client.subscribeSession.mock.calls[0]!;
      on(piece(3, "one "));
      client.moveTo("reconnecting");
      expect(texts()).toEqual([]);
      client.moveTo("connected");
      (options as unknown as Replayed).onReplayed(live(6, "one two three "));
      on(piece(7, "four"));
      expect(texts()).toEqual(["one two three four"]);
      stop();
    });

    it("is not lost while a reset's new history is read", async () => {
      applyLiveTabs(scope, [tabInfo({ lastSeq: 1, history: "h1" })]);
      const client = fakeClient();
      const stop = await attachCloudAgentTab(scope, "t-1", client);
      client.subscribeSession.mockImplementationOnce(async (_s, _t, on, options) => {
        on(ev(1, { type: "user_message", text: "again", queued: false }));
        on(piece(4, "four"));
        (options as Replayed).onReplayed(live(3, "three "));
        return () => undefined;
      });
      applyLiveTabs(scope, [tabInfo({ lastSeq: 1, history: "h2" })]);
      await vi.waitFor(() => expect(texts()).toEqual(["three four"]));
      stop();
    });

    it("is cleared after the read, as before, when an older runtime does not send it", async () => {
      applyLiveTabs(scope, [tabInfo()]);
      const client = fakeClient();
      client.subscribeSession.mockImplementation(async (_s, _t, on, options) => {
        on(piece(7, "seven "));
        (options as Replayed).onReplayed();
        on(piece(8, "eight"));
        return () => undefined;
      });
      const stop = await attachCloudAgentTab(scope, "t-1", client);
      expect(texts()).toEqual(["eight"]);
      stop();
    });
  });

  it("keeps old messages until the new history replays, then replaces them after a reset (#1326)", async () => {
    applyLiveTabs(scope, [tabInfo({ lastSeq: 5 })]);
    const client = fakeClient();
    const stopped: number[] = [];
    let replaySecond!: () => void;
    client.subscribeSession.mockImplementation(async (_s, _t, _on, options) => {
      const n = client.subscribeSession.mock.calls.length;
      if (n === 1) (options as { onReplayed?: () => void } | undefined)?.onReplayed?.();
      else replaySecond = () => (options as { onReplayed?: () => void } | undefined)?.onReplayed?.();
      return () => void stopped.push(n);
    });
    await attachCloudAgentTab(scope, "t-1", client);
    const first = client.subscribeSession.mock.calls[0]!;
    for (const seq of [1, 2, 3, 4, 5]) first[2](ev(seq, { type: "assistant_text", text: `line ${seq}` }));
    (first[3] as { onCursor: (cursor?: string) => void }).onCursor("8:5");
    // Another tab of the session says nothing new: nothing is dropped.
    applyLiveTabs(scope, [tabInfo({ lastSeq: 5 }), tabInfo({ tabId: "t-2", sessionId: "s-1" })]);
    expect(getTabLog("s-1", "t-1").events).toHaveLength(5);
    expect(client.subscribeSession).toHaveBeenCalledOnce();
    // Reset to the turn that ended at seq 2: the runtime names a new history.
    applyLiveTabs(scope, [tabInfo({ lastSeq: 2, history: "generation-2", reset: { turn: 1, undoable: true } }), tabInfo({ tabId: "t-2", sessionId: "s-1" })]);
    // Old messages remain visible until the replacement history finishes replaying.
    expect(getTabLog("s-1", "t-1").events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
    const tab = getCloudAgents(scope).tabs.find((candidate) => candidate.tabId === "t-1")!;
    expect(tab.cursor).toBeNull();
    expect(tab.info.history).toBe("generation-2");
    expect(tab.info.reset).toEqual({ turn: 1, undoable: true });
    // The old feed ends and a new one replays from the start, with no cursor.
    expect(stopped).toEqual([1]);
    await vi.waitFor(() => expect(client.subscribeSession).toHaveBeenCalledTimes(2));
    expect((client.subscribeSession.mock.calls[1]![3] as { sinceCursor?: string }).sinceCursor).toBeUndefined();
    const second = client.subscribeSession.mock.calls[1]!;
    for (const seq of [1, 2]) second[2](ev(seq, { type: "assistant_text", text: `line ${seq}` }));
    replaySecond();
    second[2](ev(6, { type: "user_message", text: "after the reset", queued: false }));
    expect(getTabLog("s-1", "t-1").events.map((e) => e.seq)).toEqual([1, 2, 6]);
    // Told again of the same history (the reset's own answer, then `session.tabs`): nothing more is dropped.
    applyLiveTab(scope, tabInfo({ lastSeq: 6, history: "generation-2", reset: { turn: 1, undoable: true } }));
    expect(getTabLog("s-1", "t-1").events.map((e) => e.seq)).toEqual([1, 2, 6]);
    expect(client.subscribeSession).toHaveBeenCalledTimes(2);
    // One tab described alone removes no other tab.
    expect(getCloudAgents(scope).tabs.map((candidate) => candidate.tabId).sort()).toEqual(["t-1", "t-2"]);
  });

  it("a reset while the first subscription is still answered replays the new history from its first event (#1398)", async () => {
    applyLiveTabs(scope, [tabInfo({ lastSeq: 5 })]);
    const client = fakeClient();
    // A first attach leaves the old history cached up to its cursor.
    const detach = await attachCloudAgentTab(scope, "t-1", client);
    const first = client.subscribeSession.mock.calls[0]!;
    for (const seq of [1, 2, 3, 4, 5]) first[2](ev(seq, { type: "assistant_text", text: `line ${seq}` }));
    (first[3] as { onCursor: (cursor?: string) => void }).onCursor("8:5");
    detach();
    // The next attach's subscription is held open.
    const stopped: number[] = [];
    let answer!: () => void;
    let replayFresh!: () => void;
    client.subscribeSession.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => (answer = resolve));
      return () => void stopped.push(2);
    });
    client.subscribeSession.mockImplementation(async (_s, _t, _on, options) => {
      replayFresh = () => (options as { onReplayed?: () => void } | undefined)?.onReplayed?.();
      return () => void stopped.push(3);
    });
    const attaching = attachCloudAgentTab(scope, "t-1", client);
    await vi.waitFor(() => expect(client.subscribeSession).toHaveBeenCalledTimes(2));
    const held = client.subscribeSession.mock.calls[1]!;
    expect((held[3] as { sinceCursor?: string }).sinceCursor).toBe("8:5");
    // Meanwhile a reset to the turn that ended at seq 2 names a new history.
    applyLiveTabs(scope, [tabInfo({ lastSeq: 2, history: "generation-2" })]);
    // Old messages remain visible until the new history finishes replaying.
    expect(getTabLog("s-1", "t-1").events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
    await vi.waitFor(() => expect(client.subscribeSession).toHaveBeenCalledTimes(3));
    const fresh = client.subscribeSession.mock.calls[2]!;
    expect((fresh[3] as { sinceCursor?: string }).sinceCursor).toBeUndefined();
    // What the retired subscription still delivers is not taken.
    held[2](ev(4, { type: "assistant_text", text: "line 4" }));
    (held[3] as { onCursor: (cursor?: string) => void }).onCursor("8:9");
    for (const seq of [1, 2]) fresh[2](ev(seq, { type: "assistant_text", text: `line ${seq}` }));
    replayFresh();
    answer();
    const stop = await attaching;
    // The retired subscription is stopped once it is answered, and the tab is read only from the new replay.
    expect(stopped).toEqual([2]);
    expect(getTabLog("s-1", "t-1").events.map((e) => e.seq)).toEqual([1, 2]);
    const tab = getCloudAgents(scope).tabs[0]!;
    expect(tab.cursor).toBeNull();
    expect(tab.historyRead).toBe(true);
    stop();
    expect(stopped).toEqual([2, 3]);
  });

  it("a newer checkpoint of a rewritten history replaces what a stopped workspace's reader kept (#1326)", async () => {
    backend.metas = [{ tabId: "t-1", epoch: 1, version: 1 }];
    const old = [1, 2, 3, 4].map((seq) => ev(seq, { type: "assistant_text", text: `old ${seq}` }));
    backend.checkpoints["t-1"] = { epoch: 1, version: 1, projection: { ...tabInfo({ lastSeq: 4 }), v: 1, events: old, truncated: false, followUps: [], updatedAt: 10 } };
    await loadCloudAgents(scope);
    expect(await refreshFromCheckpoint(scope, "t-1")).toBe(true);
    expect(getTabLog("s-1", "t-1").events.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
    backend.checkpoints["t-1"] = { epoch: 1, version: 2, projection: {
      ...tabInfo({ lastSeq: 2 }), v: 1, events: old.slice(0, 2), truncated: false, followUps: [], updatedAt: 20,
      history: "generation-2", reset: { turn: 1, filesRestored: 3, undoable: true },
    } };
    expect(await refreshFromCheckpoint(scope, "t-1")).toBe(true);
    expect(getTabLog("s-1", "t-1").events.map((e) => e.seq)).toEqual([1, 2]);
    const tab = getCloudAgents(scope).tabs[0]!;
    expect(tab.info.history).toBe("generation-2");
    expect(tab.info.reset).toEqual({ turn: 1, filesRestored: 3, undoable: true });
  });

  it("takes from a checkpoint whether the held follow-ups are paused, and that they no longer are", async () => {
    backend.metas = [{ tabId: "t-1", epoch: 1, version: 1 }];
    const followUps = [{ clientCommandId: "cmd-a", text: "then run the tests" }];
    const at = (version: number, more: Partial<Checkpoint["projection"]>): Checkpoint => ({ epoch: 1, version, projection: { ...tabInfo(), v: 1, events: [ev(version, { type: "assistant_text", text: `turn ${version}` })], truncated: false, followUps, updatedAt: version, ...more } });
    backend.checkpoints["t-1"] = at(1, { followUpsPaused: true });
    await loadCloudAgents(scope);
    await refreshFromCheckpoint(scope, "t-1");
    expect(getCloudAgents(scope).tabs[0]!.info.followUpsPaused).toBe(true);
    // A runtime that does not hold them back leaves the field out.
    backend.checkpoints["t-1"] = at(2, {});
    await refreshFromCheckpoint(scope, "t-1");
    expect(getCloudAgents(scope).tabs[0]!.info.followUpsPaused).toBe(false);
  });

  it("treats the runtime's tab list as authoritative and marks a finished tab unread", () => {
    applyLiveTabs(scope, [tabInfo(), tabInfo({ tabId: "t-2", sessionId: "s-2", created: "2026-09-29T00:00:01Z" })]);
    expect(getCloudAgents(scope).tabs.map((t) => t.tabId)).toEqual(["t-1", "t-2"]);
    applyLiveTabs(scope, [tabInfo({ status: "completed" })]);
    const tabs = getCloudAgents(scope).tabs;
    expect(tabs.map((t) => t.tabId)).toEqual(["t-1"]);
    expect(tabs[0]!.unread).toBe(true);
  });

  it("enqueues one decision per permission request, however often it is clicked", async () => {
    applyLiveTabs(scope, [tabInfo()]);
    const client = fakeClient();
    const decision = { requestId: "req-1", optionId: "allow" };
    const [first, second] = await Promise.all([decideCloudAgent(scope, "t-1", decision, client), decideCloudAgent(scope, "t-1", decision, client)]);
    expect(backend.count("cloud_agent_enqueue")).toBe(1);
    expect(first?.clientCommandId).toBe("cmd-1");
    expect(second).toBeNull();
    // A later click (or a reconnect's retry) returns the same command.
    expect((await decideCloudAgent(scope, "t-1", { requestId: "req-1", optionId: "deny" }, client))?.clientCommandId).toBe("cmd-1");
    expect(backend.count("cloud_agent_enqueue")).toBe(1);
    expect(backend.calls.find((c) => c.cmd === "cloud_agent_enqueue")!.args).toMatchObject({
      organizationId: "org-1",
      workspaceId: "ws-1",
      tabId: "t-1",
      kind: "permission-decision",
      payload: { requestId: "req-1", optionId: "allow" },
    });
    expect(client.nudgeMailbox).toHaveBeenCalledTimes(1);
  });

  it("polls the outbox until every command settled, backing off, and never resends one whose outcome is unknown", async () => {
    vi.useFakeTimers();
    applyLiveTabs(scope, [tabInfo()]);
    const entry = await sendToCloudAgent(scope, "t-1", "run the tests", null);
    expect(entry.state).toBe("queued");
    backend.syncs = [
      [{ ...entry, state: "queued" }],
      [{ ...entry, state: "queued" }],
      [{ ...entry, state: "outcome-unknown", updatedAt: 99 }],
    ];
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(backend.count("cloud_agent_outbox_sync")).toBe(2);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(backend.count("cloud_agent_outbox_sync")).toBe(3);
    expect(getCloudAgents(scope).outbox[0]!.state).toBe("outcome-unknown");
    await vi.advanceTimersByTimeAsync(POLL_MAX_MS * 4);
    expect(backend.count("cloud_agent_outbox_sync")).toBe(3);
    expect(backend.count("cloud_agent_enqueue")).toBe(1);
  });

  it("carries a model chosen while offline in the next message, and configures at once while connected", async () => {
    applyLiveTabs(scope, [tabInfo()]);
    await configureCloudAgentTab(scope, "t-1", { model: "opus", effort: "high" }, null);
    expect(getCloudAgents(scope).tabs[0]!.info).toMatchObject({ model: "opus", effort: "high" });
    await sendToCloudAgent(scope, "t-1", "go", null);
    expect(backend.calls.find((c) => c.cmd === "cloud_agent_enqueue")!.args.payload).toEqual({ text: "go", model: "opus", effort: "high" });
    await sendToCloudAgent(scope, "t-1", "again", null);
    expect(backend.calls.filter((c) => c.cmd === "cloud_agent_enqueue")[1]!.args.payload).toEqual({ text: "again" });

    const client = fakeClient();
    await configureCloudAgentTab(scope, "t-1", { model: "sonnet" }, client);
    expect(client.configureAgentTab).toHaveBeenCalledWith({ sessionId: "s-1", tabId: "t-1", model: "sonnet" });
  });

  it("PRO-22: uploads a message's images to the runtime first, then names them in the command", async () => {
    applyLiveTabs(scope, [tabInfo()]);
    const order: string[] = [];
    const mutate = vi.fn(async (method: string, _params: Record<string, unknown>) => {
      order.push(method);
      return {};
    });
    mocks.invoke.mockImplementation((cmd: string, args?: Record<string, unknown>) => {
      order.push(cmd);
      return backend.handle(cmd, args);
    });
    const client = Object.assign(fakeClient(), { mutate, hasCapability: (capability: string) => capability === "composer/3" });
    await sendToCloudAgent(scope, "t-1", "what is this?", client, [{ mediaType: "image/png", data: "YWJj", name: "shot.png" }]);
    const payload = backend.calls.find((c) => c.cmd === "cloud_agent_enqueue")!.args.payload as { text: string; images: { id: string }[] };
    expect(payload).toEqual({ text: "what is this?", images: [{ id: expect.stringMatching(/^att-/), mediaType: "image/png", name: "shot.png" }] });
    expect(mutate).toHaveBeenCalledWith("session.attach", expect.objectContaining({ sessionId: "s-1", tabId: "t-1", attachmentId: payload.images[0]!.id, data: "YWJj", last: true }));
    expect(order.indexOf("session.attach")).toBeLessThan(order.indexOf("cloud_agent_enqueue"));
    // The image itself never rides in the command.
    expect(JSON.stringify(payload)).not.toContain("YWJj");
  });

  it("PRO-22: Send again sends a message's images again, and never the message without them", async () => {
    applyLiveTabs(scope, [tabInfo()]);
    const mutate = vi.fn(async (_method: string, _params: Record<string, unknown>) => ({}));
    const client = Object.assign(fakeClient(), { mutate, hasCapability: (capability: string) => capability === "composer/3" });
    const image = { mediaType: "image/png", data: "YWJj", name: "shot.png" };
    const payloads = () => backend.calls.filter((c) => c.cmd === "cloud_agent_enqueue").map((c) => c.args.payload as { text: string; images?: { id: string }[] });

    // Images alone: the first attempt's fate is unknown, and the second carries the same image.
    const first = await sendToCloudAgent(scope, "t-1", "", client, [image]);
    expect(first.images).toBe(1);
    const again = await sendAgain(scope, { ...first, state: "outcome-unknown" }, client);
    expect(payloads()[1]).toEqual({ text: "", images: [{ id: payloads()[0]!.images![0]!.id, mediaType: "image/png", name: "shot.png" }] });
    expect(mutate).toHaveBeenCalledTimes(2);
    expect(again.images).toBe(1);
    // The old entry gave its images to the new one; the new one can go again.
    await sendAgain(scope, { ...again, state: "outcome-unknown" }, client);
    expect(payloads()[2]!.images).toHaveLength(1);

    // Text with an image, after the app no longer holds the image (a restart): not sent as text alone.
    const afterRestart = { clientCommandId: "cmd-old", tabId: "t-1", kind: "send" as const, text: "what is this?", images: 2, state: "outcome-unknown" as const, createdAt: 1, updatedAt: 1 };
    await expect(sendAgain(scope, afterRestart, client)).rejects.toThrow(SEND_AGAIN_IMAGES_GONE);
    // Nor when the images cannot be uploaded now.
    const third = await sendToCloudAgent(scope, "t-1", "look", client, [image]);
    await expect(sendAgain(scope, { ...third, state: "outcome-unknown" }, null)).rejects.toThrow("Not connected to the VM");
    expect(payloads()).toHaveLength(4);
    // A message without images goes again as before.
    await sendAgain(scope, { ...afterRestart, images: undefined }, null);
    expect(payloads()[4]).toEqual({ text: "what is this?" });
  });

  it("PRO-22: lets a settled message's images go", async () => {
    vi.useFakeTimers();
    applyLiveTabs(scope, [tabInfo()]);
    const client = Object.assign(fakeClient(), { mutate: vi.fn(async () => ({})), hasCapability: () => true });
    const entry = await sendToCloudAgent(scope, "t-1", "look", client, [{ mediaType: "image/png", data: "YWJj" }]);
    backend.syncs = [[{ ...entry, state: "rejected", category: "attachment-missing" }]];
    await vi.advanceTimersByTimeAsync(1_000);
    expect(getCloudAgents(scope).outbox[0]!.state).toBe("rejected");
    await expect(sendAgain(scope, { ...entry, state: "outcome-unknown" }, client)).rejects.toThrow(SEND_AGAIN_IMAGES_GONE);
  });

  it("PRO-22: sends nothing when the images cannot reach the runtime", async () => {
    applyLiveTabs(scope, [tabInfo()]);
    const image = [{ mediaType: "image/png", data: "YWJj" }];
    await expect(sendToCloudAgent(scope, "t-1", "look", null, image)).rejects.toThrow("Not connected to the VM");
    await expect(sendToCloudAgent(scope, "t-1", "look", fakeClient(false), image)).rejects.toThrow("Not connected to the VM");
    const old = Object.assign(fakeClient(), { hasCapability: () => false });
    await expect(sendToCloudAgent(scope, "t-1", "look", old, image)).rejects.toThrow("newer VM runtime");
    // The upload was refused: the message does not go without its image.
    const mutate = vi.fn(async () => {
      throw new WorkspaceRpcError("forbidden", "attaching an image needs driver access to the workspace", "session.attach");
    });
    const refused = Object.assign(fakeClient(), { mutate, hasCapability: () => true });
    await expect(sendToCloudAgent(scope, "t-1", "look", refused, image)).rejects.toThrow("needs driver access");
    expect(backend.count("cloud_agent_enqueue")).toBe(0);
  });

  it("sends an approver's setting change with their next message instead of a live configure the runtime would refuse", async () => {
    applyLiveTabs(scope, [tabInfo()]);
    // A driver who may approve, on a participate attachment: `session.configure` needs manage.
    const approver = fakeClient(true, { authority: "participate", you: { userId: "u-bob", role: "driver", canApprove: true } });
    expect(configuresLive(approver)).toBe(false);
    await configureCloudAgentTab(scope, "t-1", { mode: "acceptEdits" }, approver);
    expect(approver.configureAgentTab).not.toHaveBeenCalled();
    // The picker shows what was chosen, and the tab says it is still waiting for a message.
    expect(getCloudAgents(scope).tabs[0]).toMatchObject({ info: { permissionMode: "acceptEdits" }, pendingConfig: { mode: "acceptEdits" } });
    // The runtime's next tab list (still the old mode) does not snap the picker back.
    applyLiveTabs(scope, [tabInfo()]);
    expect(getCloudAgents(scope).tabs[0]!.info.permissionMode).toBe("acceptEdits");

    await sendToCloudAgent(scope, "t-1", "go", approver);
    expect(backend.calls.find((c) => c.cmd === "cloud_agent_enqueue")!.args.payload).toEqual({ text: "go", mode: "acceptEdits" });
    expect(getCloudAgents(scope).tabs[0]!.pendingConfig).toBeNull();
    // Once it went out, the runtime's word is shown again.
    applyLiveTabs(scope, [tabInfo({ permissionMode: "acceptEdits" })]);
    expect(getCloudAgents(scope).tabs[0]!.info.permissionMode).toBe("acceptEdits");
  });

  it("says so when the runtime ignored a message's settings, and stops promising them", async () => {
    vi.useFakeTimers();
    applyLiveTabs(scope, [tabInfo()]);
    const approver = fakeClient(true, { authority: "participate", you: { userId: "u-bob", role: "driver", canApprove: true } });
    await configureCloudAgentTab(scope, "t-1", { mode: "acceptEdits" }, approver);
    const entry = await sendToCloudAgent(scope, "t-1", "go", approver);
    expect(getCloudAgents(scope).tabs[0]).toMatchObject({ pendingConfig: null });
    expect(getCloudAgents(scope).tabs[0]!.settingsIgnored).toBeFalsy();
    // Approval was revoked before the runtime applied it: the receipt says the settings were ignored.
    backend.syncs = [[{ ...entry, state: "applied", updatedAt: 50, receipt: { settingsIgnored: true } }]];
    await vi.advanceTimersByTimeAsync(1_000);
    expect(getCloudAgents(scope).tabs[0]!.settingsIgnored).toBe(true);
    // The runtime's own mode is what the picker shows again.
    applyLiveTabs(scope, [tabInfo()]);
    expect(getCloudAgents(scope).tabs[0]!.info.permissionMode).toBe(tabInfo().permissionMode);
    // The same receipt seen again says nothing new once the notice is gone.
    await configureCloudAgentTab(scope, "t-1", { mode: "plan" }, approver);
    expect(getCloudAgents(scope).tabs[0]).toMatchObject({ settingsIgnored: false, pendingConfig: { mode: "plan" } });
    backend.syncs = [[{ ...entry, state: "applied", updatedAt: 51, receipt: { settingsIgnored: true } }]];
    await sendToCloudAgent(scope, "t-1", "again", approver);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(getCloudAgents(scope).tabs[0]!.settingsIgnored).toBeFalsy();
  });

  it("drops an unsent setting change, with the notice, for someone who may no longer make it", async () => {
    applyLiveTabs(scope, [tabInfo()]);
    await configureCloudAgentTab(scope, "t-1", { model: "opus" }, null);
    discardPendingConfig(scope, "t-1");
    expect(getCloudAgents(scope).tabs[0]).toMatchObject({ pendingConfig: null, settingsIgnored: true });
    await sendToCloudAgent(scope, "t-1", "go", null);
    // The message goes without settings the runtime would only ignore.
    expect(backend.calls.find((c) => c.cmd === "cloud_agent_enqueue")!.args.payload).toEqual({ text: "go" });
    // Nothing pending: nothing to drop, nothing to say.
    resetCloudAgents();
    applyLiveTabs(scope, [tabInfo()]);
    discardPendingConfig(scope, "t-1");
    expect(getCloudAgents(scope).tabs[0]!.settingsIgnored).toBeFalsy();
  });

  it("configures live only for a manage attachment whose person is still a manager", () => {
    expect(configuresLive(null)).toBe(false);
    expect(configuresLive(fakeClient(false))).toBe(false);
    expect(configuresLive(fakeClient())).toBe(true);
    expect(configuresLive(fakeClient(true, { you: { userId: "u-a", role: "manager", canApprove: true } }))).toBe(true);
    // A demoted admin's lingering manage attachment, and every participate one.
    expect(configuresLive(fakeClient(true, { you: { userId: "u-a", role: "driver", canApprove: true } }))).toBe(false);
    expect(configuresLive(fakeClient(true, { authority: "participate" }))).toBe(false);
    // No member list yet: the attachment decides, as before sharing existed.
    expect(configuresLive(fakeClient(true, { you: { userId: "u-a", role: "none", canApprove: false, listed: false } }))).toBe(true);
  });

  it("reads and writes a tab's cache for the account its store was made for, even once another is signed in", async () => {
    vi.useFakeTimers();
    setCloudAgentAccount("account-a");
    await loadCloudAgents(scope);
    applyLiveTabs(scope, [tabInfo()]);
    setDraft("t-1", "A's text");
    // The status says B before the queued save fires: the save still names A, so the native side refuses it.
    setCloudAgentAccount("account-b");
    await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS + 1);
    const accounts = (cmd: string) => backend.calls.filter((call) => call.cmd === cmd).map((call) => call.args.account);
    expect(accounts("cloud_agent_cache_load")).toEqual(["account-a"]);
    expect(new Set(accounts("cloud_agent_cache_save"))).toEqual(new Set(["account-a"]));
    // B's own store, after the reset a user change brings, is B's.
    resetCloudAgents();
    await loadCloudAgents(scope);
    expect(accounts("cloud_agent_cache_load")).toEqual(["account-a", "account-b"]);
    setCloudAgentAccount(null);
  });

  it("keeps an unsent composer draft across a restart, and sending clears it (PRO-23)", async () => {
    vi.useFakeTimers();
    applyLiveTabs(scope, [tabInfo()]);
    setDraft("t-1", "half a thought");
    await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS + 1);
    expect(backend.cache["t-1"]!.draft).toBe("half a thought");

    // The app restarts: nothing is in memory, and the cache brings the draft back.
    resetCloudAgents();
    setDraft("t-1", "");
    await loadCloudAgents(scope);
    expect(getDraft("t-1")).toBe("half a thought");

    // Sent (the composer empties it): the cache forgets it.
    setDraft("t-1", "");
    await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS + 1);
    expect(backend.cache["t-1"]!.draft).toBeUndefined();
  });

  it("a draft from the cache never replaces what is typed in the tab already, and a tab the runtime lists while the cache is read still gets it back", async () => {
    backend.cache["t-1"] = { tab: tabInfo(), events: [], cursor: null, checkpoint: null, unread: false, completed: false, draft: "from before", updatedAt: 1 };
    backend.cache["t-2"] = { tab: tabInfo({ tabId: "t-2" }), events: [], cursor: null, checkpoint: null, unread: false, completed: false, draft: "older", updatedAt: 1 };
    const loading = loadCloudAgents(scope);
    applyLiveTabs(scope, [tabInfo()]);
    setDraft("t-2", "typed since");
    await loading;
    expect(getDraft("t-1")).toBe("from before");
    expect(getDraft("t-2")).toBe("typed since");
    setDraft("t-1", "");
    setDraft("t-2", "");
  });

  it("keeps an offline setting across a restart, and a change made while a send is queued goes with the next one", async () => {
    vi.useFakeTimers();
    applyLiveTabs(scope, [tabInfo()]);
    await configureCloudAgentTab(scope, "t-1", { model: "opus" }, null);
    await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS + 1);
    expect(backend.cache["t-1"]!.pendingConfig).toEqual({ model: "opus" });

    // The app restarts: the cache brings the unsent setting back.
    resetCloudAgents();
    await loadCloudAgents(scope);
    expect(getCloudAgents(scope).tabs[0]!.pendingConfig).toEqual({ model: "opus" });

    // A change lands while the send is being enqueued: it is not dropped.
    let release!: () => void;
    const original = backend.handle;
    mocks.invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "cloud_agent_enqueue") await new Promise<void>((resolve) => (release = resolve));
      return original(cmd, args);
    });
    const sending = sendToCloudAgent(scope, "t-1", "go", null);
    await vi.advanceTimersByTimeAsync(0);
    await configureCloudAgentTab(scope, "t-1", { effort: "high" }, null);
    release();
    await sending;
    expect(backend.calls.find((c) => c.cmd === "cloud_agent_enqueue")!.args.payload).toEqual({ text: "go", model: "opus" });
    expect(getCloudAgents(scope).tabs[0]!.pendingConfig).toEqual({ model: "opus", effort: "high" });
  });

  it("runs one outbox polling loop per workspace however many commands are sent while a sync is in flight", async () => {
    vi.useFakeTimers();
    applyLiveTabs(scope, [tabInfo()]);
    let inFlight = 0;
    let maxInFlight = 0;
    const original = backend.handle;
    mocks.invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd !== "cloud_agent_outbox_sync") return original(cmd, args);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5_000));
      inFlight--;
      return original(cmd, args);
    });
    await sendToCloudAgent(scope, "t-1", "one", null);
    await vi.advanceTimersByTimeAsync(1_000); // the first sync starts and hangs for 5 s
    await sendToCloudAgent(scope, "t-1", "two", null);
    await sendToCloudAgent(scope, "t-1", "three", null);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(maxInFlight).toBe(1);
    const syncs = backend.count("cloud_agent_outbox_sync");
    // One chain: at most one sync per (5 s sync + its delay) window.
    expect(syncs).toBeLessThanOrEqual(4);
  });

  it("keeps the process state when a status change does not carry it", async () => {
    applyLiveTabs(scope, [tabInfo({ process: "exited" })]);
    const client = fakeClient();
    await attachCloudAgentTab(scope, "t-1", client);
    const onStatus = (client.subscribeSession.mock.calls[0]![3] as { onStatus: (change: Record<string, unknown>) => void }).onStatus;
    onStatus({ sessionId: "s-1", tabId: "t-1", status: "in_progress" });
    expect(getCloudAgents(scope).tabs[0]!.info).toMatchObject({ status: "in_progress", process: "exited" });
  });

  it("merges by event id, and a saved event replaces an unsaved indicator whose seq a restarted runtime reused", async () => {
    applyLiveTabs(scope, [tabInfo()]);
    const client = fakeClient();
    await attachCloudAgentTab(scope, "t-1", client);
    const onEvent = client.subscribeSession.mock.calls[0]![2];
    onEvent(ev(1, { type: "assistant_text", text: "hello" }));
    onEvent({ ...ev(2, { type: "usage_update", inputTokens: 1 } as unknown as Payload), id: "usage-before-restart" });
    // The runtime restarted: its next saved event takes seq 2, and the full resync replays seq 1 again.
    onEvent(ev(1, { type: "assistant_text", text: "hello" }));
    onEvent({ ...ev(2, { type: "status", text: "The workspace runtime restarted" }), id: "status-after-restart" });
    const events = getTabLog("s-1", "t-1").events;
    expect(events.map((e) => e.id)).toEqual(["t-1-e1", "status-after-restart"]);
  });

  describe("a compaction's status in a cloud tab (#644)", () => {
    // What the runtime saved of a compaction that started and has not ended.
    const started = (): AgentEvent[] => {
      const scope = { sessionId: "s-1", tabId: "t-1", conversationId: null, provider: "claude", threadId: "thread", subagentId: null };
      return [
        ev(1, { type: "context_compaction_lifecycle", persisted: true, evidence: { scope, type: "connection_opened", generation: 1 } }),
        ev(2, { type: "context_compaction_lifecycle", persisted: true, confirmedStart: true, evidence: { scope, type: "item_started", generation: 1, turnId: "turn", itemId: "item" } }),
      ];
    };
    /** What the chat says of it, as the tab's log stands. */
    const shown = () => {
      const log = getTabLog("s-1", "t-1");
      const transcript = buildTranscript(log.events, true, { compactionContinuityKnown: log.compactionContinuityKnown });
      if (transcript.compacting) return "compacting";
      const row = transcript.turns.flatMap((turn) => turn.work).find((item) => item.kind === "compaction");
      return row?.kind === "compaction" ? row.lifecycle?.state : "none";
    };
    /** Attach a feed that replays the started compaction, and hand back the runtime's word that its replay is in. */
    const replaying = (client: ReturnType<typeof fakeClient>) => {
      const replays: (() => void)[] = [];
      client.subscribeSession.mockImplementation(async (_s, _t, onEvent, options) => {
        for (const event of started()) onEvent(event);
        replays.push((options as { onReplayed: () => void }).onReplayed);
        return () => undefined;
      });
      return replays;
    };

    it("is known only once the live replay is in over a live connection, and unknown while that connection is down or once the feed ended", async () => {
      applyLiveTabs(scope, [tabInfo({ lastSeq: 2 })]);
      const client = fakeClient();
      const replays = replaying(client);
      const stop = await attachCloudAgentTab(scope, "t-1", client);
      // Its events are here; the runtime's word that nothing came after them is not.
      expect(shown()).toBe("unknown");
      replays[0]!();
      expect(shown()).toBe("compacting");
      // Dropped: how it ends would not be heard here.
      client.moveTo("reconnecting");
      expect(shown()).toBe("unknown");
      // A replay that comes in while the connection is not up attests nothing either.
      replays[0]!();
      expect(shown()).toBe("unknown");
      // Back, and caught up again once the resume's replay is in.
      client.moveTo("connected");
      expect(shown()).toBe("unknown");
      replays[0]!();
      expect(shown()).toBe("compacting");
      stop();
      expect(shown()).toBe("unknown");
      // A replay answered after the feed ended (its view went away) attests nothing.
      replays[0]!();
      expect(shown()).toBe("unknown");
    });

    it("stays known while another view's feed of the tab is still caught up, and is unknown when a feed's subscribe fails", async () => {
      applyLiveTabs(scope, [tabInfo({ lastSeq: 2 })]);
      const client = fakeClient();
      const replays = replaying(client);
      const first = await attachCloudAgentTab(scope, "t-1", client);
      const second = await attachCloudAgentTab(scope, "t-1", client);
      for (const replayed of replays) replayed();
      first();
      expect(shown()).toBe("compacting");
      second();
      expect(shown()).toBe("unknown");

      const failing = fakeClient();
      failing.subscribeSession.mockImplementation(async (_s, _t, onEvent, options) => {
        for (const event of started()) onEvent(event);
        (options as { onReplayed: () => void }).onReplayed();
        throw new WorkspaceRpcError("forbidden", "no", "session.subscribe");
      });
      await expect(attachCloudAgentTab(scope, "t-1", failing)).rejects.toThrow("no");
      expect(shown()).toBe("unknown");
    });
  });

  it("sends over live RPC for a development runtime and refuses what needs the mailbox", async () => {
    const dev = { organizationId: "", workspaceId: "dev-runtime" };
    await loadCloudAgents(dev);
    expect(backend.calls).toEqual([]);
    applyLiveTabs(dev, [tabInfo()]);
    const client = Object.assign(fakeClient(), { mutate: vi.fn(async () => ({})) });
    const entry = await sendToCloudAgent(dev, "t-1", "hello", client);
    expect(client.mutate).toHaveBeenCalledWith("session.send", { sessionId: "s-1", tabId: "t-1", text: "hello" }, expect.stringMatching(/^send-[0-9a-f]{32}$/));
    expect(entry.state).toBe("applied");
    await sendToCloudAgent(dev, "t-1", "from an agent", client, [], { fromAgent: true });
    expect(client.mutate).toHaveBeenLastCalledWith("session.send", { sessionId: "s-1", tabId: "t-1", text: "from an agent", fromAgent: true }, expect.stringMatching(/^send-/));
    // What the runtime refused to type or to queue is said in its own words, not as a bare code (PRO-88).
    const refusals = [
      new WorkspaceRpcError("conflict", "A turn is running: send this command when it has ended.", "session.send", { reason: "command-not-queued" }),
      new WorkspaceRpcError("forbidden", "Not sent: a message that starts with ! runs as a shell command.", "session.send", { reason: "shell-command-forbidden", command: "!" }),
    ];
    for (const refusal of refusals) {
      client.mutate.mockRejectedValueOnce(refusal);
      const shown = await sendToCloudAgent(dev, "t-1", "/model opus", client).catch((error: unknown) => errorText(error));
      expect(shown).toBe(refusal.message);
    }
    // Any other failure keeps its code.
    client.mutate.mockRejectedValueOnce(new WorkspaceRpcError("lease_held", "someone else is driving this tab", "session.send", {}));
    expect(await sendToCloudAgent(dev, "t-1", "hello", client).catch((error: unknown) => errorText(error))).toBe("lease_held");
    await expect(steerCloudAgent(dev, "t-1", "x", client)).rejects.toThrow(DEV_SCOPE_NOTICE);
    await expect(stopCloudAgent(dev, "t-1", client)).rejects.toThrow(DEV_SCOPE_NOTICE);
    await expect(decideCloudAgent(dev, "t-1", { requestId: "r", optionId: "allow" }, client)).rejects.toThrow(DEV_SCOPE_NOTICE);
    await flushCloudAgentCache(dev);
    expect(backend.calls).toEqual([]);
  });

  it("steers, stops and answers on a machine live, with one request id per decision (PRO-347)", async () => {
    const machine = { organizationId: "", workspaceId: "machine:m1" };
    await loadCloudAgents(machine);
    applyLiveTabs(machine, [tabInfo()]);
    const client = Object.assign(fakeClient(true, { capabilities: ["session/1", "agent-commands/1"] }), { mutate: vi.fn(async (..._args: unknown[]) => ({})) });
    expect((await steerCloudAgent(machine, "t-1", "use the cursor", client)).state).toBe("applied");
    expect(client.mutate).toHaveBeenLastCalledWith("session.steer", { sessionId: "s-1", tabId: "t-1", text: "use the cursor" });
    expect((await stopCloudAgent(machine, "t-1", client)).state).toBe("applied");
    expect(client.mutate).toHaveBeenLastCalledWith("session.stop", { sessionId: "s-1", tabId: "t-1" });

    // A decision that may have landed before the link dropped is sent again with the same id, so the machine applies it once.
    client.mutate.mockRejectedValueOnce(new Error("connection lost"));
    await expect(decideCloudAgent(machine, "t-1", { requestId: "r-1", optionId: "allow" }, client)).rejects.toThrow();
    await decideCloudAgent(machine, "t-1", { requestId: "r-1", optionId: "allow" }, client);
    const decides = client.mutate.mock.calls.filter(([method]) => method === "session.decide");
    expect(decides).toHaveLength(2);
    expect(decides[0]![1]).toEqual({ sessionId: "s-1", tabId: "t-1", requestId: "r-1", optionId: "allow" });
    expect(typeof decides[0]![2]).toBe("string");
    expect(decides[1]![2]).toBe(decides[0]![2]);
    // Another request gets its own.
    await decideCloudAgent(machine, "t-1", { requestId: "r-2", answers: { q: "yes" } }, client);
    expect(client.mutate.mock.calls.at(-1)![2]).not.toBe(decides[0]![2]);

    // Already answered elsewhere: said in words, not as a code.
    client.mutate.mockRejectedValueOnce(new WorkspaceRpcError("conflict", "conflict", "session.decide", { reason: "request-not-pending" }));
    expect(await decideCloudAgent(machine, "t-1", { requestId: "r-3", optionId: "allow" }, client).catch((error: unknown) => errorText(error))).toMatch(/already answered/);

    // Away: nothing is queued on this computer.
    client.moveTo("reconnecting");
    await expect(steerCloudAgent(machine, "t-1", "x", client)).rejects.toThrow(/Not connected/);
    await flushCloudAgentCache(machine);
    expect(backend.calls).toEqual([]);
  });

  // #1328: a held follow-up is changed by its sending command's id, on the runtime that holds it.
  describe("changing a held follow-up", () => {
    it("goes through the mailbox and waits for the runtime's receipt", async () => {
      vi.useFakeTimers();
      applyLiveTabs(scope, [tabInfo()]);
      const client = fakeClient(true, { capabilities: ["session/1", "follow-ups/1"] });
      expect(changesFollowUps(scope, client)).toBe(true);
      let done = false;
      const edited = changeCloudFollowUp(scope, "t-1", { op: "edit", followUpId: "cmd-held", text: "use tabs" }, client).then(() => (done = true));
      await vi.advanceTimersByTimeAsync(0);
      expect(backend.calls.find((call) => call.cmd === "cloud_agent_enqueue")!.args).toMatchObject({ tabId: "t-1", kind: "follow-up", payload: { op: "edit", followUpId: "cmd-held", text: "use tabs" } });
      expect(client.nudgeMailbox).toHaveBeenCalled();
      expect(done).toBe(false);
      const [entry] = backend.outbox;
      backend.syncs = [[{ ...entry!, state: "applied", updatedAt: 50 }]];
      await vi.advanceTimersByTimeAsync(1_000);
      await edited;
      expect(done).toBe(true);
    });

    it("throws the runtime's refusal, in its words", async () => {
      vi.useFakeTimers();
      applyLiveTabs(scope, [tabInfo()]);
      const client = fakeClient(true, { capabilities: ["session/1", "follow-ups/1"] });
      const released = changeCloudFollowUp(scope, "t-1", { op: "release", followUpId: "cmd-gone" }, client);
      const failed = released.catch((error: unknown) => errorText(error));
      await vi.advanceTimersByTimeAsync(0);
      const [entry] = backend.outbox;
      const message = "That message is no longer held: it went to the agent, or was withdrawn.";
      backend.syncs = [[{ ...entry!, state: "rejected", category: "follow-up-gone", receipt: { v: 1, outcome: "rejected", message }, updatedAt: 50 }]];
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await failed).toBe(message);
      // Never sent twice: the change is made again from the queue as it is then.
      expect(() => sendAgain(scope, entry!, client)).toThrow(/never sent twice/);
      // A cloud service from before the command refuses it as malformed: said as that.
      const refused = changeCloudFollowUp(scope, "t-1", { op: "withdraw", followUpId: "cmd-held" }, client).catch((error: unknown) => errorText(error));
      await vi.advanceTimersByTimeAsync(0);
      const last = backend.outbox.at(-1)!;
      backend.syncs = [[{ ...last, state: "rejected", category: "cloud_workspace_request_invalid", updatedAt: 60 }]];
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await refused).toBe(FOLLOW_UPS_OLD_SERVICE);
    });

    it("is live on a machine, by its request id, and refused by one that cannot take it", async () => {
      const machine = { organizationId: "", workspaceId: "machine:m4" };
      await loadCloudAgents(machine);
      applyLiveTabs(machine, [tabInfo()]);
      const client = Object.assign(fakeClient(true, { capabilities: ["session/1", "agent-commands/1", "follow-ups/1"] }), { mutate: vi.fn(async (..._args: unknown[]) => ({})) });
      // The send's request id is what names the follow-up it became.
      const sent = await sendToCloudAgent(machine, "t-1", "after this", client);
      expect(sent.clientCommandId).toBe(client.mutate.mock.calls[0]![2]);
      await changeCloudFollowUp(machine, "t-1", { op: "withdraw", followUpId: sent.clientCommandId }, client);
      expect(client.mutate).toHaveBeenLastCalledWith("session.followUp", { sessionId: "s-1", tabId: "t-1", op: "withdraw", followUpId: sent.clientCommandId });
      client.mutate.mockRejectedValueOnce(new WorkspaceRpcError("conflict", "That message is no longer held: it went to the agent, or was withdrawn.", "session.followUp", { reason: "follow-up-gone" }));
      expect(await changeCloudFollowUp(machine, "t-1", { op: "release", followUpId: "x" }, client).catch((error: unknown) => errorText(error))).toMatch(/no longer held/);
      const old = Object.assign(fakeClient(true, { capabilities: ["session/1", "agent-commands/1"] }), { mutate: vi.fn() });
      expect(changesFollowUps(machine, old)).toBe(false);
      await expect(changeCloudFollowUp(machine, "t-1", { op: "withdraw", followUpId: "x" }, old)).rejects.toThrow(FOLLOW_UPS_OLD_RUNTIME);
      expect(old.mutate).not.toHaveBeenCalled();
      await flushCloudAgentCache(machine);
      expect(backend.calls).toEqual([]);
    });
  });

  it("sends the settings chosen while away with a machine's next prompt", async () => {
    const machine = { organizationId: "", workspaceId: "machine:m2" };
    await loadCloudAgents(machine);
    applyLiveTabs(machine, [tabInfo()]);
    const client = Object.assign(fakeClient(true, { capabilities: ["session/1", "agent-commands/1"] }), { mutate: vi.fn(async () => ({ settingsIgnored: false })) });
    await configureCloudAgentTab(machine, "t-1", { model: "opus" }, Object.assign(fakeClient(false, { capabilities: ["session/1", "agent-commands/1"] }), { mutate: vi.fn() })).catch(() => undefined);
    expect(getCloudAgents(machine).tabs[0]!.pendingConfig).toEqual({ model: "opus" });
    await sendToCloudAgent(machine, "t-1", "hello", client);
    expect(client.mutate).toHaveBeenCalledWith("session.send", { sessionId: "s-1", tabId: "t-1", text: "hello", model: "opus" }, expect.stringMatching(/^send-/));
    expect(getCloudAgents(machine).tabs[0]!.pendingConfig ?? null).toBeNull();
  });

  it("PRO-407: uploads a machine message's files first, then names them in session.send", async () => {
    const machine = { organizationId: "", workspaceId: "machine:m3" };
    await loadCloudAgents(machine);
    applyLiveTabs(machine, [tabInfo()]);
    const client = Object.assign(fakeClient(true, { capabilities: ["session/1", "agent-commands/1", "composer/3", "composer/4"] }), { mutate: vi.fn(async (..._args: unknown[]) => ({})) });
    await sendToCloudAgent(machine, "t-1", "read this", client, [], { files: [{ name: "plan.md", data: "IyBQbGFu", mediaType: "text/markdown" }] });
    const [attach, send] = client.mutate.mock.calls;
    expect(attach![0]).toBe("session.attach");
    expect(attach![1]).toEqual({ sessionId: "s-1", tabId: "t-1", attachmentId: expect.stringMatching(/^att-/), kind: "file", name: "plan.md", mediaType: "text/markdown", offset: 0, data: "IyBQbGFu", last: true });
    const id = (attach![1] as { attachmentId: string }).attachmentId;
    expect(send![0]).toBe("session.send");
    expect(send![1]).toEqual({ sessionId: "s-1", tabId: "t-1", text: "read this", files: [{ id, name: "plan.md", mediaType: "text/markdown" }] });
    // The file itself never rides in the message.
    expect(JSON.stringify(send![1])).not.toContain("IyBQbGFu");

  });

  it("#1329: uploads a cloud message's files to the runtime first, then names them in the mailbox command", async () => {
    applyLiveTabs(scope, [tabInfo()]);
    const order: string[] = [];
    const mutate = vi.fn(async (method: string, _params: Record<string, unknown>) => {
      order.push(method);
      return {};
    });
    mocks.invoke.mockImplementation((cmd: string, args?: Record<string, unknown>) => {
      order.push(cmd);
      return backend.handle(cmd, args);
    });
    const client = Object.assign(fakeClient(), { mutate, hasCapability: (capability: string) => capability === "composer/3" || capability === "composer/4" });
    const file = { name: "plan.md", data: "IyBQbGFu", mediaType: "text/markdown" };
    const entry = await sendToCloudAgent(scope, "t-1", "read this", client, [{ mediaType: "image/png", data: "YWJj", name: "shot.png" }], { files: [file] });
    const [attachFile, attachImage] = mutate.mock.calls;
    expect(attachFile![1]).toEqual({ sessionId: "s-1", tabId: "t-1", attachmentId: expect.stringMatching(/^att-/), kind: "file", name: "plan.md", mediaType: "text/markdown", offset: 0, data: "IyBQbGFu", last: true });
    expect(attachImage![1]).toMatchObject({ attachmentId: expect.stringMatching(/^att-/), data: "YWJj" });
    const payload = backend.calls.find((c) => c.cmd === "cloud_agent_enqueue")!.args.payload as { text: string; files: { id: string }[] };
    expect(payload).toEqual({
      text: "read this",
      images: [{ id: (attachImage![1] as { attachmentId: string }).attachmentId, mediaType: "image/png", name: "shot.png" }],
      files: [{ id: (attachFile![1] as { attachmentId: string }).attachmentId, name: "plan.md", mediaType: "text/markdown" }],
    });
    expect(order.lastIndexOf("session.attach")).toBeLessThan(order.indexOf("cloud_agent_enqueue"));
    // The file itself never rides in the command.
    expect(JSON.stringify(payload)).not.toContain("IyBQbGFu");
    expect(entry.files).toBe(1);

    // Send again carries the same file again, under the same upload id.
    await sendAgain(scope, { ...entry, state: "outcome-unknown" }, client);
    const again = backend.calls.filter((c) => c.cmd === "cloud_agent_enqueue")[1]!.args.payload as { files: { id: string }[] };
    expect(again.files).toEqual(payload.files);
  });

  it("#1329: sends nothing when a cloud message's files cannot reach the runtime", async () => {
    applyLiveTabs(scope, [tabInfo()]);
    const files = [{ name: "plan.md", data: "IyBQbGFu" }];
    await expect(sendToCloudAgent(scope, "t-1", "read this", null, [], { files })).rejects.toThrow(CLOUD_FILES_NEED_CONNECTION);
    // A runtime from before `composer/4` takes images only.
    const old = Object.assign(fakeClient(), { mutate: vi.fn(async () => ({})), hasCapability: (capability: string) => capability === "composer/3" });
    await expect(sendToCloudAgent(scope, "t-1", "read this", old, [], { files })).rejects.toThrow(CLOUD_FILES_OLD_RUNTIME);
    expect(old.mutate).not.toHaveBeenCalled();
    expect(backend.calls.some((call) => call.cmd === "cloud_agent_enqueue")).toBe(false);
  });

  // Found in a live two-user test: a pane kept "chunk 98 of 150 / Working" long after the turn had finished.
  describe("a turn that finished while this desktop was away", () => {
    const projection = (status: AgentTabInfo["status"], events: AgentEvent[]): Checkpoint["projection"] => ({
      v: 1,
      sessionId: "s-1",
      tabId: "t-1",
      title: null,
      harness: "claude",
      model: "",
      effort: null,
      permissionMode: "manual",
      status,
      process: "running",
      events,
      truncated: false,
      followUps: [],
      updatedAt: 10,
    });

    it("takes the finished turn from the checkpoint once the connection is gone, never while it is up", async () => {
      applyLiveTabs(scope, [tabInfo({ status: "in_progress", lastSeq: 2 })]);
      backend.checkpoints["t-1"] = { epoch: 7, version: 5, projection: projection("completed", [ev(2, { type: "assistant_text", text: "chunk 98" }), ev(3, { type: "assistant_text", text: "chunk 150" })]) };
      // Connected: the runtime's own word is newer than any checkpoint.
      await refreshFromCheckpoint(scope, "t-1");
      expect(getCloudAgents(scope).tabs[0]!.info.status).toBe("in_progress");
      // The connection went away: that status is only the last one known.
      backend.checkpoints["t-1"] = { ...backend.checkpoints["t-1"]!, version: 6 };
      markCloudAgentsOffline(scope);
      expect(await refreshFromCheckpoint(scope, "t-1")).toBe(true);
      const tab = getCloudAgents(scope).tabs[0]!;
      expect(tab.info.status).toBe("completed");
      expect(tab.unread).toBe(true);
      expect(getTabLog("s-1", "t-1").events.map((e) => e.seq)).toEqual([2, 3]);
    });

    it("never goes back to an older checkpoint's status", async () => {
      applyLiveTabs(scope, [tabInfo({ status: "in_progress", lastSeq: 9 })]);
      markCloudAgentsOffline(scope);
      // Taken before the turn this desktop saw start: its "completed" is the turn before.
      backend.checkpoints["t-1"] = { epoch: 7, version: 5, projection: projection("completed", [ev(4, { type: "assistant_text", text: "the turn before" })]) };
      await refreshFromCheckpoint(scope, "t-1");
      expect(getCloudAgents(scope).tabs[0]!.info.status).toBe("in_progress");
    });

    it("never takes the status of an empty checkpoint, or of one behind the transcript held here", async () => {
      // The runtime's tab list said seq 2; the transcript streamed here went on to seq 6.
      applyLiveTabs(scope, [tabInfo({ status: "in_progress", lastSeq: 2 })]);
      const client = fakeClient();
      client.subscribeSession.mockImplementation(async (_s, _t, onEvent) => {
        for (const seq of [3, 4, 5, 6]) onEvent(ev(seq, { type: "assistant_text", text: `chunk ${seq}` }));
        return () => undefined;
      });
      (await attachCloudAgentTab(scope, "t-1", client))();
      markCloudAgentsOffline(scope);
      // No events to tell by: its "completed" may be any turn's.
      backend.checkpoints["t-1"] = { epoch: 7, version: 5, projection: projection("completed", []) };
      await refreshFromCheckpoint(scope, "t-1");
      expect(getCloudAgents(scope).tabs[0]!.info.status).toBe("in_progress");
      // Past the tab list's seq (2) but behind the transcript (6): still older than what was seen.
      backend.checkpoints["t-1"] = { epoch: 7, version: 6, projection: projection("completed", [ev(4, { type: "assistant_text", text: "chunk 4" })]) };
      await refreshFromCheckpoint(scope, "t-1");
      expect(getCloudAgents(scope).tabs[0]!.info.status).toBe("in_progress");
      // As far as the transcript: its status is the newer one.
      backend.checkpoints["t-1"] = { epoch: 7, version: 7, projection: projection("completed", [ev(6, { type: "assistant_text", text: "chunk 6" }), ev(7, { type: "assistant_text", text: "chunk 7" })]) };
      await refreshFromCheckpoint(scope, "t-1");
      expect(getCloudAgents(scope).tabs[0]!.info.status).toBe("completed");
    });

    it("on a connect, takes each tab's status from the runtime and the tail of a tab nothing streams from its checkpoint", async () => {
      applyLiveTabs(scope, [tabInfo({ status: "in_progress", lastSeq: 2 }), tabInfo({ tabId: "t-2", status: "in_progress", lastSeq: 1 })]);
      markCloudAgentsOffline(scope);
      backend.checkpoints["t-1"] = { epoch: 7, version: 5, projection: projection("completed", [ev(2, { type: "assistant_text", text: "chunk 98" }), ev(3, { type: "assistant_text", text: "chunk 150" })]) };
      const client = fakeClient();
      // The open tab streams live: it replays from its cursor, not from a checkpoint.
      await attachCloudAgentTab(scope, "t-2", client);
      client.listAgentTabs.mockResolvedValue([tabInfo({ status: "completed", lastSeq: 3 }), tabInfo({ tabId: "t-2", status: "idle", lastSeq: 8 })]);
      await reconcileCloudAgents(scope, client);
      const tabs = getCloudAgents(scope).tabs;
      expect(tabs.map((tab) => [tab.tabId, tab.info.status])).toEqual([["t-1", "completed"], ["t-2", "idle"]]);
      expect(getTabLog("s-1", "t-1").events.map((e) => e.seq)).toEqual([2, 3]);
      expect(backend.calls.filter((call) => call.cmd === "cloud_agent_checkpoint").map((call) => call.args.tabId)).toEqual(["t-1"]);
    });
  });
});

it("uses verified checkpoint chronology even when its retained event tail is empty", async () => {
  backend.cache["t-1"] = {
    tab: tabInfo(), events: [], cursor: null, checkpoint: { epoch: 7, version: 1 },
    unread: false, completed: false, updatedAt: 1,
  };
  backend.checkpoints["t-1"] = {
    epoch: 7, version: 2,
    projection: { ...tabInfo(), v: 1, events: [], truncated: true, updatedAt: 999,
      created: "2026-10-01T00:00:00Z", lastMessageAt: "2026-10-04T00:00:00Z",
      sessionCreated: "2026-09-01T00:00:00Z", sessionLastMessageAt: "2026-10-05T00:00:00Z",
    },
  };
  await loadCloudAgents(scope);
  expect(await refreshFromCheckpoint(scope, "t-1")).toBe(true);
  expect(getCloudAgents(scope).tabs[0].info).toMatchObject({
    created: "2026-10-01T00:00:00Z", lastMessageAt: "2026-10-04T00:00:00Z",
    sessionCreated: "2026-09-01T00:00:00Z", sessionLastMessageAt: "2026-10-05T00:00:00Z",
  });
  await flushCloudAgentCache(scope);
  expect(backend.cache["t-1"].tab.lastMessageAt).toBe("2026-10-04T00:00:00Z");
});

it("retains message presence from a legacy checkpoint with no verified time or retained events", async () => {
  backend.cache["t-1"] = {
    tab: tabInfo(), events: [], cursor: null, checkpoint: { epoch: 7, version: 1 },
    unread: false, completed: false, updatedAt: 1,
  };
  backend.checkpoints["t-1"] = {
    epoch: 7, version: 2,
    projection: { ...tabInfo(), v: 1, events: [], truncated: true, updatedAt: 999,
      hasMessages: true, sessionHasMessages: true,
    },
  };
  await loadCloudAgents(scope);
  expect(await refreshFromCheckpoint(scope, "t-1")).toBe(true);
  const client = fakeClient();
  client.listAgentTabs.mockResolvedValue([tabInfo({ status: "idle", hasMessages: false, sessionHasMessages: false })]);
  await reconcileCloudAgents(scope, client);
  expect(getCloudAgents(scope).tabs[0].info).toMatchObject({ hasMessages: true, sessionHasMessages: true });
  expect(getCloudAgents(scope).tabs[0].info.lastMessageAt).toBeUndefined();
  await flushCloudAgentCache(scope);
  expect(backend.cache["t-1"].tab).toMatchObject({ hasMessages: true, sessionHasMessages: true });
});


describe("account read markers and local unread", () => {
  it("clears only activity covered by the matching runtime session marker, including delayed live replay", () => {
    configureCloudReadMarkers("a", null);
    const at = "2026-11-14T10:00:00Z";
    applyLiveTabs(scope, [tabInfo({ status: "completed", lastMessageAt: at })]);
    expect(getCloudAgents(scope).tabs[0].unread).toBe(true);
    reconcileCloudReadMarker(scope.organizationId, scope.workspaceId, { sessionId: "s-1", readAt: at });
    expect(getCloudAgents(scope).tabs[0].unread).toBe(false);
    applyLiveTabs(scope, [tabInfo({ status: "completed", lastMessageAt: at })]);
    expect(getCloudAgents(scope).tabs[0].unread).toBe(false);
    applyLiveTabs(scope, [tabInfo({ status: "in_progress", lastMessageAt: "2026-11-14T11:00:00Z" })]);
    applyLiveTabs(scope, [tabInfo({ status: "completed", lastMessageAt: "2026-11-14T11:00:00Z" })]);
    expect(getCloudAgents(scope).tabs[0].unread).toBe(true);
  });
  it("keeps local read working when the server denies a marker write and sends a session ID rather than tab ID", async () => {
    const send = vi.fn().mockRejectedValue({ code: "cloud_workspace_collaboration_forbidden" });
    configureCloudReadMarkers("a", send);
    applyLiveTabs(scope, [tabInfo({ status: "completed", lastMessageAt: "2026-11-14T10:00:00Z" })]);
    await markCloudAgentRead(scope, "t-1", null);
    expect(send).toHaveBeenCalledWith(scope.organizationId, scope.workspaceId, "2026-11-14T10:00:00.000Z", "s-1");
    expect(getCloudAgents(scope).tabs[0].unread).toBe(false);
  });
  it("tells the runtime that a failed turn was looked at, though its warning keeps the tab waiting, and never of one that asks", async () => {
    const markAgentTabRead = vi.fn(async () => undefined);
    const client = { connection: { state: "connected" }, markAgentTabRead } as unknown as Parameters<typeof markCloudAgentRead>[2];
    applyLiveTabs(scope, [tabInfo({ status: "waiting", pendingPermissions: [{}] as never })]);
    await markCloudAgentRead(scope, "t-1", client);
    expect(markAgentTabRead).not.toHaveBeenCalled();
    applyLiveTabs(scope, [tabInfo({ status: "waiting", pendingPermissions: [] })]);
    await markCloudAgentRead(scope, "t-1", client);
    expect(markAgentTabRead).toHaveBeenCalledWith("s-1", "t-1");
  });
});


it("blocks revoked native cache/live replay across store resets until a fresh authorized list", async () => {
  setCloudAgentAccount("revoked-account");
  applyLiveTabs(scope, [tabInfo({ title: "private" })]);
  setCloudAgentsAccess(scope, false);
  resetCloudAgents();
  await loadCloudAgents(scope);
  applyLiveTabs(scope, [tabInfo({ title: "stale private" })]);
  expect(getCloudAgents(scope).tabs).toEqual([]);
  expect(backend.count("cloud_agent_cache_load")).toBe(0);
  setCloudAgentsAccess(scope, true);
  applyLiveTabs(scope, [tabInfo({ title: "authorized" })]);
  expect(getCloudAgents(scope).tabs[0].info.title).toBe("authorized");
  setCloudAgentAccount(null);
});


it("discards an in-flight native cache read when access is revoked before it resolves", async () => {
  let resolve!: (value: { tabs: Record<string, CachedTab> }) => void;
  const pending = new Promise<{ tabs: Record<string, CachedTab> }>((r) => { resolve = r; });
  mocks.invoke.mockImplementation((cmd: string, args?: Record<string, unknown>) => cmd === "cloud_agent_cache_load" ? pending : backend.handle(cmd, args));
  const loading = loadCloudAgents(scope);
  setCloudAgentsAccess(scope, false);
  resolve({ tabs: { "t-1": { tab: tabInfo({ title: "secret" }), events: [], cursor: null, checkpoint: null, unread: true, completed: true, updatedAt: 1 } } });
  await loading;
  expect(getCloudAgents(scope).tabs).toEqual([]);
  expect(backend.count("cloud_agent_outbox")).toBe(0);
  setCloudAgentsAccess(scope, true);
});


it("blocks minimal revocations before the catalog knows an organization, across A -> B -> A", async () => {
  setCloudAgentAccount("a");
  denyCloudAgentsWorkspace(scope.workspaceId);
  setCloudAgentAccount("b"); resetCloudAgents();
  applyLiveTabs(scope, [tabInfo({ title: "B's tab" })]);
  expect(getCloudAgents(scope).tabs).toHaveLength(1);
  setCloudAgentAccount("a"); resetCloudAgents();
  await loadCloudAgents(scope);
  applyLiveTabs(scope, [tabInfo({ title: "revoked" })]);
  expect(getCloudAgents(scope).tabs).toEqual([]);
  expect(backend.count("cloud_agent_cache_load")).toBe(0);
  setCloudAgentsAccess(scope, true);
  setCloudAgentAccount(null);
});

it("ignores callbacks from a revoked live feed after a fresh catalog grants access again", async () => {
  applyLiveTabs(scope, [tabInfo()]);
  const client = fakeClient();
  const off = await attachCloudAgentTab(scope, "t-1", client);
  const oldEvent = client.subscribeSession.mock.calls[0]![2];
  const options = client.subscribeSession.mock.calls[0]![3] as { onStatus: (value: { status: string }) => void };
  setCloudAgentsAccess(scope, false);
  setCloudAgentsAccess(scope, true);
  applyLiveTabs(scope, [tabInfo({ title: "current" })]);
  oldEvent(ev(1, { type: "assistant_text", text: "revoked content" }));
  options.onStatus({ status: "completed" });
  expect(getTabLog("s-1", "t-1").events).toEqual([]);
  expect(getCloudAgents(scope).tabs[0].info).toMatchObject({ title: "current", status: "idle" });
  off();
});

it("ignores a runtime tab list from before an account store was replaced", async () => {
  let resolve!: (tabs: AgentTabInfo[]) => void;
  const client = fakeClient();
  client.listAgentTabs.mockReturnValueOnce(new Promise((r) => { resolve = r; }));
  const pending = reconcileCloudAgents(scope, client);
  resetCloudAgents();
  applyLiveTabs(scope, [tabInfo({ title: "new account" })]);
  resolve([tabInfo({ title: "old account's secret" })]);
  await pending;
  expect(getCloudAgents(scope).tabs[0].info.title).toBe("new account");
});

describe("cloud VM sync & state reliability (S2, S3, S6, S10)", () => {
  it("S2: does not mark a tab live or historyRead when initial subscribe resolves without replay, and surfaces historyError", async () => {
    applyLiveTabs(scope, [tabInfo({ lastSeq: 2 })]);
    const client = fakeClient();
    // Simulate WorkspaceRpcClient swallowing an initial timeout: subscribeSession resolves without calling onReplayed.
    client.subscribeSession.mockImplementationOnce(async () => () => undefined);
    const stop = await attachCloudAgentTab(scope, "t-1", client);
    const tab = getCloudAgents(scope).tabs[0]!;
    expect(tab.live).toBe(false);
    expect(tab.historyRead).toBe(false);
    expect(tab.historyError).toBeTruthy();
    // Once a later background retry replays, live & historyRead turn true and historyError clears.
    const onReplayed = (client.subscribeSession.mock.calls[0]![3] as { onReplayed?: () => void }).onReplayed;
    client.subscribeSession.mock.calls[0]![2](ev(1, { type: "assistant_text", text: "recovered" }));
    onReplayed?.();
    const healed = getCloudAgents(scope).tabs[0]!;
    expect(healed.live).toBe(true);
    expect(healed.historyRead).toBe(true);
    expect(healed.historyError).toBeNull();
    stop();
  });

  it("S2b: a saved checkpoint can heal a tab whose initial live subscribe resolved without replay", async () => {
    applyLiveTabs(scope, [tabInfo({ lastSeq: 1 })]);
    const client = fakeClient();
    client.subscribeSession.mockImplementationOnce(async () => () => undefined);
    const stop = await attachCloudAgentTab(scope, "t-1", client);
    backend.checkpoints["t-1"] = {
      epoch: 1,
      version: 1,
      projection: {
        v: 1,
        ...tabInfo({ lastSeq: 1 }),
        events: [ev(1, { type: "assistant_text", text: "from checkpoint" })],
        truncated: false,
        followUps: [],
        updatedAt: 10,
      },
    };
    expect(await refreshFromCheckpoint(scope, "t-1")).toBe(true);
    expect(getTabLog("s-1", "t-1").events.map((e) => e.seq)).toEqual([1]);
    expect(getCloudAgents(scope).tabs[0]!.historyRead).toBe(true);
    expect(getCloudAgents(scope).tabs[0]!.historyError).toBeNull();
    stop();
  });

  it("S3: retries failed reconcileCloudAgents with backoff while connected until status recovers", async () => {
    vi.useFakeTimers();
    try {
      applyLiveTabs(scope, [tabInfo({ status: "in_progress", lastSeq: 1 })]);
      const client = fakeClient();
      client.listAgentTabs
        .mockRejectedValueOnce(new WorkspaceRpcError("session.tabs", "unavailable", "unavailable"))
        .mockResolvedValueOnce([tabInfo({ status: "completed", lastSeq: 1 })]);
      await reconcileCloudAgents(scope, client).catch(() => undefined);
      expect(getCloudAgents(scope).tabs[0]!.info.status).toBe("in_progress");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(client.listAgentTabs).toHaveBeenCalledTimes(2);
      expect(getCloudAgents(scope).tabs[0]!.info.status).toBe("completed");
    } finally {
      vi.useRealTimers();
    }
  });

  it("S3: cancels pending reconcile retry when the connection drops or goes offline", async () => {
    vi.useFakeTimers();
    try {
      applyLiveTabs(scope, [tabInfo({ status: "in_progress", lastSeq: 1 })]);
      const client = fakeClient();
      client.listAgentTabs.mockRejectedValue(new WorkspaceRpcError("session.tabs", "unavailable", "unavailable"));
      await reconcileCloudAgents(scope, client).catch(() => undefined);
      expect(client.listAgentTabs).toHaveBeenCalledTimes(1);
      client.moveTo("reconnecting");
      markCloudAgentsOffline(scope);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(client.listAgentTabs).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("S6: retries a failed restart() subscribe after a reset while connected and keeps old messages until replay arrives", async () => {
    vi.useFakeTimers();
    try {
      applyLiveTabs(scope, [tabInfo({ lastSeq: 3, history: "h1" })]);
      const client = fakeClient();
      let call = 0;
      client.subscribeSession.mockImplementation(async (_s, _t, on, options) => {
        call++;
        if (call === 1) {
          for (const seq of [1, 2, 3]) on(ev(seq, { type: "assistant_text", text: `old ${seq}` }));
          (options as { onReplayed?: () => void } | undefined)?.onReplayed?.();
          return () => undefined;
        }
        if (call === 2) {
          throw new WorkspaceRpcError("session.subscribe", "unavailable", "unavailable");
        }
        on(ev(1, { type: "assistant_text", text: "new 1" }));
        on(ev(2, { type: "assistant_text", text: "new 2" }));
        (options as { onReplayed?: () => void } | undefined)?.onReplayed?.();
        return () => undefined;
      });
      const stop = await attachCloudAgentTab(scope, "t-1", client);
      expect(getTabLog("s-1", "t-1").events.map((e) => e.seq)).toEqual([1, 2, 3]);
      // Reset triggers restart(); first retry fails with transient unavailable, old messages stay visible.
      applyLiveTabs(scope, [tabInfo({ lastSeq: 2, history: "h2" })]);
      await Promise.resolve();
      await Promise.resolve();
      expect(getTabLog("s-1", "t-1").events.map((e) => e.seq)).toEqual([1, 2, 3]);
      // Backoff retries while connected and atomically swaps in the new history.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(client.subscribeSession).toHaveBeenCalledTimes(3);
      expect(getTabLog("s-1", "t-1").events.map((e) => e.seq)).toEqual([1, 2]);
      expect(getCloudAgents(scope).tabs[0]!.historyRead).toBe(true);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["rejected", "expired", "cancelled"] as const)(
    "S10: allows answering a still-pending approval again after the previous decision %s",
    async (state) => {
      vi.useFakeTimers();
      try {
        applyLiveTabs(scope, [tabInfo({ status: "waiting", pendingPermissions: [{ requestId: "r1", toolName: "Bash", input: {}, options: [] }] })]);
        const first = await decideCloudAgent(scope, "t-1", { requestId: "r1", optionId: "allow" }, null);
        expect(first).toBeTruthy();
        expect(isDeciding(scope, "r1")).toBe(true);
        // Mark the outbox entry with the terminal failure state via outbox polling sync.
        const updated: OutboxEntry = {
          ...first!,
          requestId: "r1",
          state,
          category: state === "rejected" ? "receipt-store-failed" : undefined,
          updatedAt: first!.updatedAt + 10,
        };
        backend.outbox = [updated];
        await vi.advanceTimersByTimeAsync(2_000);
        expect(decisionFor(getCloudAgents(scope).outbox, "r1")).toBeUndefined();
        expect(isDeciding(scope, "r1")).toBe(false);
        expect(hasExpiredDecision(scope, "r1")).toBe(state === "expired");
        if (state === "expired") {
          expect(expiredDecisionFor(getCloudAgents(scope).outbox, "r1")?.clientCommandId).toBe(first!.clientCommandId);
          expect(EXPIRED_DECISION_NOTE).toBe("Your answer didn't reach the workspace");
        }
        const second = await decideCloudAgent(scope, "t-1", { requestId: "r1", optionId: "allow" }, null);
        expect(second?.clientCommandId).not.toBe(first?.clientCommandId);
        // Once answered again, expired-decision notice clears immediately.
        expect(hasExpiredDecision(scope, "r1")).toBe(false);
        expect(isDeciding(scope, "r1")).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("S10: expiredDecisionFor only inspects the latest permission-decision entry for a requestId", () => {
    const expired: OutboxEntry = { clientCommandId: "c1", tabId: "t-1", kind: "permission-decision", text: null, requestId: "r1", state: "expired", createdAt: 1, updatedAt: 2 };
    const cancelled: OutboxEntry = { clientCommandId: "c2", tabId: "t-1", kind: "permission-decision", text: null, requestId: "r1", state: "cancelled", createdAt: 3, updatedAt: 4 };
    expect(expiredDecisionFor([expired], "r1")?.clientCommandId).toBe("c1");
    expect(expiredDecisionFor([expired, cancelled], "r1")).toBeUndefined();
  });
});

describe("S4 & S5: paginated long chats, older-VM fallback, and late events", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  class SimulatedVm {
    msgs = new Set<(m: unknown) => void>();
    states = new Set<(s: WorkspaceConnectionState) => void>();
    up = false;
    log: AgentEvent[] = [];
    epoch = "e1";
    subs = new Set<string>();
    n = 0;
    reads = 0;
    drops = 0;
    // Hosted relay WebSocket payload limit (1 MiB, after E2EE + base64).
    limit = 1024 * 1024;
    autoReconnect = true;
    supportsPagination = true;
    transport = {
      send: (f: { id: string; method: string; params?: Record<string, unknown> }) => {
        if (!this.up) return false;
        const answer = (result: unknown) => queueMicrotask(() => {
          if (!this.up) return;
          for (const l of [...this.msgs]) l({ id: f.id, ok: true, result });
        });
        if (f.method === "session.subscribe") {
          this.reads++;
          const sinceCursor = typeof f.params?.sinceCursor === "string" ? f.params.sinceCursor : undefined;
          const since = sinceCursor ? Number(sinceCursor.split(":")[2]) : 0;
          const maxBytes = this.supportsPagination && typeof f.params?.maxBytes === "number" ? f.params.maxBytes : Infinity;
          const remaining = this.log.filter((e) => e.seq > since).map((e) => ({ cursor: this.cur(e.seq), event: e }));
          const page: { cursor: string; event: AgentEvent }[] = [];
          let bytes = 256;
          for (const entry of remaining) {
            const sz = JSON.stringify(entry).length + 1;
            if (page.length > 0 && bytes + sz > maxBytes) break;
            page.push(entry);
            bytes += sz;
          }
          const hasMore = page.length < remaining.length;
          const lastSeq = page.at(-1)?.event.seq ?? since;
          const id = hasMore ? null : `sub-${++this.n}`;
          const result = hasMore
            ? { subscriptionId: null, sessionId: "s-1", tabId: "t-1", events: page, cursor: this.cur(lastSeq), hasMore: true }
            : { subscriptionId: id, sessionId: "s-1", tabId: "t-1", events: page, cursor: this.cur(lastSeq), hasMore: false };
          if ((JSON.stringify(result).length * 4) / 3 > this.limit) {
            queueMicrotask(() => this.drop());
            return true;
          }
          if (id) this.subs.add(id);
          answer(result);
        } else if (f.method === "session.unsubscribe") {
          this.subs.delete(String(f.params?.subscriptionId ?? ""));
          answer({});
        } else {
          answer({});
        }
        return true;
      },
      onMessage: (l: (m: unknown) => void) => { this.msgs.add(l); return () => this.msgs.delete(l); },
      onState: (l: (s: WorkspaceConnectionState) => void) => { this.states.add(l); return () => this.states.delete(l); },
      close: () => {},
    };
    client!: WorkspaceRpcClient;
    cur = (s: number) => `7:${this.epoch}:${s}`;
    connect() {
      this.up = true;
      for (const l of [...this.states]) {
        l({ state: "connected", runtimeGeneration: 7, runtimeEpoch: this.epoch, runtimeVersion: "x", capabilities: ["session/1", "session/2", "session/3", "agents/1"], authority: "manage" });
      }
    }
    drop() {
      this.drops++;
      this.up = false;
      this.subs.clear();
      for (const l of [...this.states]) l({ state: "reconnecting", attempt: this.drops, reason: "1006", retryInMs: 250 });
      if (this.autoReconnect) setTimeout(() => this.connect(), 250);
    }
    emitLive(e: AgentEvent, cursorSeq = e.seq) {
      for (const id of this.subs) {
        for (const l of [...this.msgs]) l({ event: "session.event", params: { subscriptionId: id, cursor: this.cur(cursorSeq), event: e } });
      }
    }
  }

  it("S4: loads >3 MB chat across pages without dropping the connection", async () => {
    const { WorkspaceRpcClient: RealClient } = await import("@terminalx/portable/workspace");
    const vm = new SimulatedVm();
    vm.client = new RealClient(vm.transport as never);
    for (let i = 1; i <= 400; i++) vm.log.push(ev(i, { type: "assistant_text", text: "x".repeat(8_300) }));
    applyLiveTabs(scope, [tabInfo({ lastSeq: 400 })]);
    vm.connect();
    const stop = await followCloudAgentTab(scope, "t-1", vm.client);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(getTabLog("s-1", "t-1").events).toHaveLength(400);
    expect(vm.drops).toBe(0);
    expect(vm.reads).toBeGreaterThan(1);
    stop();
    vm.client.close();
  });

  it("S4 fallback: older non-paginated VM breaks reconnect loop after 2 oversized drops and shows saved copy", async () => {
    const { WorkspaceRpcClient: RealClient } = await import("@terminalx/portable/workspace");
    const vm = new SimulatedVm();
    vm.supportsPagination = false;
    vm.client = new RealClient(vm.transport as never);
    for (let i = 1; i <= 400; i++) vm.log.push(ev(i, { type: "assistant_text", text: "x".repeat(8_300) }));
    backend.checkpoints["t-1"] = {
      epoch: 1,
      version: 1,
      projection: {
        sessionId: "s-1",
        tabId: "t-1",
        status: "idle",
        events: [ev(1, { type: "assistant_text", text: "saved copy" })],
      },
    } as unknown as Checkpoint;
    applyLiveTabs(scope, [tabInfo({ lastSeq: 400 })]);
    vm.connect();
    const stop = await followCloudAgentTab(scope, "t-1", vm.client);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(vm.drops).toBe(2);
    expect(vm.reads).toBe(2);
    const current = getCloudAgents(scope).tabs[0];
    expect(current.live).toBe(false);
    expect(current.historyRead).toBe(true);
    expect(getTabLog("s-1", "t-1").events.map((e) => e.seq)).toEqual([1]);
    stop();
    vm.client.close();
  });

  it("S4 fallback: sets historyError after 2 oversized drops when no saved copy exists", async () => {
    const { WorkspaceRpcClient: RealClient } = await import("@terminalx/portable/workspace");
    const vm = new SimulatedVm();
    vm.supportsPagination = false;
    vm.client = new RealClient(vm.transport as never);
    for (let i = 1; i <= 400; i++) vm.log.push(ev(i, { type: "assistant_text", text: "x".repeat(8_300) }));
    applyLiveTabs(scope, [tabInfo({ lastSeq: 400 })]);
    vm.connect();
    const stop = await followCloudAgentTab(scope, "t-1", vm.client);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(vm.drops).toBe(2);
    expect(vm.reads).toBe(2);
    const current = getCloudAgents(scope).tabs[0];
    expect(current.live).toBe(false);
    expect(current.historyError).toBeTruthy();
    stop();
    vm.client.close();
  });

  it("S4 fallback: paired machine oversized drop sets a machine-specific historyError without reading checkpoints", async () => {
    const { WorkspaceRpcClient: RealClient } = await import("@terminalx/portable/workspace");
    const machineScope = { organizationId: "", workspaceId: "m-1" };
    const vm = new SimulatedVm();
    vm.supportsPagination = false;
    vm.client = new RealClient(vm.transport as never);
    for (let i = 1; i <= 400; i++) vm.log.push(ev(i, { type: "assistant_text", text: "x".repeat(8_300) }));
    applyLiveTabs(machineScope, [tabInfo({ lastSeq: 400 })]);
    vm.connect();
    const stop = await followCloudAgentTab(machineScope, "t-1", vm.client);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(vm.drops).toBe(2);
    expect(vm.reads).toBe(2);
    const current = getCloudAgents(machineScope).tabs[0];
    expect(current.live).toBe(false);
    expect(current.historyError).toMatch(/machine/i);
    expect(current.historyError).not.toMatch(/saved copy/i);
    expect(backend.calls.filter((c) => c.cmd === "cloud_agent_checkpoint")).toHaveLength(0);
    stop();
    vm.client.close();
  });

  it("S4 fallback: breaks reconnect loop after 2 drops even when caller unsubscribes on disconnect and re-follows on reconnect", async () => {
    const { WorkspaceRpcClient: RealClient } = await import("@terminalx/portable/workspace");
    const vm = new SimulatedVm();
    vm.supportsPagination = false;
    vm.client = new RealClient(vm.transport as never);
    for (let i = 1; i <= 400; i++) vm.log.push(ev(i, { type: "assistant_text", text: "x".repeat(8_300) }));
    backend.checkpoints["t-1"] = {
      epoch: 1,
      version: 1,
      projection: {
        sessionId: "s-1",
        tabId: "t-1",
        status: "idle",
        events: [ev(1, { type: "assistant_text", text: "saved copy" })],
      },
    } as unknown as Checkpoint;
    applyLiveTabs(scope, [tabInfo({ lastSeq: 400 })]);

    // Mirror React useEffect: followCloudAgentTab when connected, stop() when disconnected.
    let activeStop: (() => void) | null = null;
    const unlistenState = vm.client.onState((st) => {
      if (st.state === "connected") {
        void followCloudAgentTab(scope, "t-1", vm.client).then((s) => { activeStop = s; });
      } else {
        activeStop?.();
        activeStop = null;
      }
    });

    vm.connect();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(vm.drops).toBe(2);
    expect(vm.reads).toBe(2);
    const current = getCloudAgents(scope).tabs[0];
    expect(current.live).toBe(false);
    expect(current.historyRead).toBe(true);
    expect(getTabLog("s-1", "t-1").events.map((e) => e.seq)).toEqual([1]);
    unlistenState();
    (activeStop as (() => void) | null)?.();
    vm.client.close();
  });

  it("S5: late turn_checkpoint event with lower seq merges in order without regressing cursor", async () => {
    const { WorkspaceRpcClient: RealClient } = await import("@terminalx/portable/workspace");
    const vm = new SimulatedVm();
    vm.client = new RealClient(vm.transport as never);
    applyLiveTabs(scope, [tabInfo()]);
    vm.connect();
    const stop = await followCloudAgentTab(scope, "t-1", vm.client);
    await vi.advanceTimersByTimeAsync(100);
    vm.emitLive(ev(2, { type: "user_message", text: "next prompt", queued: false }), 2);
    vm.emitLive(ev(1, { type: "turn_checkpoint", seq: 1, base: "abc", head: "def" } as Payload), 1);
    expect(getTabLog("s-1", "t-1").events.map((e) => e.seq)).toEqual([1, 2]);
    expect(getCloudAgents(scope).tabs[0].cursor).toBe("7:e1:2");
    stop();
    vm.client.close();
  });
});

describe("pending local reads on offline/reconnect and viewed live updates", () => {
  it("tracks offline reads for cloud VMs and paired machines, flushes on reconnect without re-marking unread, and marks subsequent new turns unread", async () => {
    for (const targetScope of [scope, { organizationId: "", workspaceId: "machine-1" }]) {
      applyLiveTabs(targetScope, [tabInfo({ status: "completed", lastSeq: 5 })]);
      expect(getCloudAgents(targetScope).tabs[0]!.unread).toBe(true);

      // Read while offline (client is null).
      await markCloudAgentRead(targetScope, "t-1", null);
      expect(getCloudAgents(targetScope).tabs[0]!.unread).toBe(false);
      expect(getCloudAgents(targetScope).tabs[0]!.info.status).toBe("idle");

      // Reconnect: runtime still reports the old completed turn before receiving markAgentTabRead.
      const client = fakeClient(true);
      client.listAgentTabs.mockResolvedValue([tabInfo({ status: "completed", lastSeq: 5 })]);
      await reconcileCloudAgents(targetScope, client);

      expect(client.markAgentTabRead).toHaveBeenCalledWith("s-1", "t-1");
      expect(getCloudAgents(targetScope).tabs[0]!.unread).toBe(false);
      expect(getCloudAgents(targetScope).tabs[0]!.info.status).toBe("idle");

      // A genuinely new subsequent turn after reconnect and flush still marks unread.
      applyLiveTabs(targetScope, [tabInfo({ status: "in_progress", lastSeq: 6 })], client);
      applyLiveTabs(targetScope, [tabInfo({ status: "completed", lastSeq: 7 })], client);
      expect(getCloudAgents(targetScope).tabs[0]!.unread).toBe(true);
      expect(getCloudAgents(targetScope).tabs[0]!.info.status).toBe("completed");
    }
  });

  it("tells the runtime on reconnect that a failed turn was read offline, though its warning keeps the tab waiting", async () => {
    const failed = tabInfo({ status: "waiting", lastSeq: 5 });
    applyLiveTabs(scope, [failed]);
    await markCloudAgentRead(scope, "t-1", null);
    const client = fakeClient(true);
    client.listAgentTabs.mockResolvedValue([failed]);
    await reconcileCloudAgents(scope, client);
    expect(client.markAgentTabRead).toHaveBeenCalledWith("s-1", "t-1");
  });

  it.each([
    ["asks a question", { pendingPermissions: [{ requestId: "q", toolName: "AskUserQuestion", input: {}, options: [] }] }],
    ["waits for another reason than the failure that was read", { lastSeq: 6 }],
  ])("does not pass on an old read of a chat that since %s", async (_what, since) => {
    const failed = tabInfo({ status: "waiting", lastSeq: 5 });
    applyLiveTabs(scope, [failed]);
    await markCloudAgentRead(scope, "t-1", null);
    const client = fakeClient(true);
    client.listAgentTabs.mockResolvedValue([{ ...failed, ...since }]);
    await reconcileCloudAgents(scope, client);
    expect(client.markAgentTabRead).not.toHaveBeenCalled();
  });

  it("retries a failed markAgentTabRead on the next live tabs sync without flipping unread back to true", async () => {
    applyLiveTabs(scope, [tabInfo({ status: "completed", lastSeq: 3 })]);
    const client = fakeClient(true);
    client.markAgentTabRead.mockRejectedValueOnce(new Error("transient_disconnect"));

    await expect(markCloudAgentRead(scope, "t-1", client)).rejects.toThrow("transient_disconnect");
    expect(getCloudAgents(scope).tabs[0]!.unread).toBe(false);
    expect(getCloudAgents(scope).tabs[0]!.info.status).toBe("idle");

    // Live notification arrives before retry succeeds: must not flip unread back on, and flushes retry.
    let notify: ((n: { event: string; params: unknown }) => void) | null = null;
    client.onNotification.mockImplementation((cb: (n: { event: string; params: unknown }) => void) => {
      notify = cb;
      return () => undefined;
    });
    const stop = watchLiveTabs(scope, client);
    notify!({ event: "session.tabs", params: { tabs: [tabInfo({ status: "completed", lastSeq: 3 })] } });
    await Promise.resolve();
    stop();

    expect(client.markAgentTabRead).toHaveBeenCalledTimes(2);
    expect(getCloudAgents(scope).tabs[0]!.unread).toBe(false);
    expect(getCloudAgents(scope).tabs[0]!.info.status).toBe("idle");
  });

  it("does not swallow a genuinely new turn that completed while offline before reconnect", async () => {
    applyLiveTabs(scope, [tabInfo({ status: "completed", lastSeq: 5, lastMessageAt: "2026-11-14T10:00:00Z" })]);
    await markCloudAgentRead(scope, "t-1", null);
    expect(getCloudAgents(scope).tabs[0]!.unread).toBe(false);

    // While offline, a second turn ran and completed with a higher lastSeq.
    const client = fakeClient(true);
    client.listAgentTabs.mockResolvedValue([
      tabInfo({ status: "completed", lastSeq: 12, lastMessageAt: "2026-11-14T11:00:00Z" }),
    ]);
    await reconcileCloudAgents(scope, client);

    expect(client.markAgentTabRead).not.toHaveBeenCalled();
    expect(getCloudAgents(scope).tabs[0]!.unread).toBe(true);
    expect(getCloudAgents(scope).tabs[0]!.info.status).toBe("completed");
  });

  it("drops pending reads on non-retryable RPC refusals and deduplicates concurrent in-flight markCloudAgentRead calls", async () => {
    applyLiveTabs(scope, [tabInfo({ status: "completed", lastSeq: 4 })]);
    const client = fakeClient(true);
    let resolveFirst!: (value: undefined) => void;
    client.markAgentTabRead.mockImplementationOnce(() => new Promise<undefined>((r) => { resolveFirst = r; }));

    const first = markCloudAgentRead(scope, "t-1", client);
    const second = markCloudAgentRead(scope, "t-1", client);
    expect(client.markAgentTabRead).toHaveBeenCalledTimes(1);
    resolveFirst(undefined);
    await Promise.all([first, second]);

    // Non-retryable permission_denied drops pendingRead so later session.tabs does not loop forever.
    applyLiveTabs(scope, [tabInfo({ status: "completed", lastSeq: 8 })]);
    client.markAgentTabRead.mockRejectedValueOnce(new WorkspaceRpcError("permission_denied", "view only", "session.markRead"));
    await markCloudAgentRead(scope, "t-1", client);
    expect(client.markAgentTabRead).toHaveBeenCalledTimes(2);

    applyLiveTabs(scope, [tabInfo({ status: "idle", lastSeq: 8 })], client);
    await Promise.resolve();
    expect(client.markAgentTabRead).toHaveBeenCalledTimes(2);

    // Also drops non-retryable error during flushPendingReads after an offline read.
    applyLiveTabs(scope, [tabInfo({ status: "completed", lastSeq: 9 })]);
    await markCloudAgentRead(scope, "t-1", null);
    client.markAgentTabRead.mockRejectedValueOnce(new WorkspaceRpcError("forbidden", "forbidden", "session.markRead"));
    client.listAgentTabs.mockResolvedValue([tabInfo({ status: "completed", lastSeq: 9 })]);
    await syncLiveTabs(scope, client);
    expect(client.markAgentTabRead).toHaveBeenCalledTimes(3);

    // Next sync must not retry the permanently refused read.
    client.listAgentTabs.mockResolvedValue([tabInfo({ status: "completed", lastSeq: 9 })]);
    await syncLiveTabs(scope, client);
    expect(client.markAgentTabRead).toHaveBeenCalledTimes(3);
  });

  it("preserves an explicit manual unread mark when attachCloudAgentTab onStatus reports completed for a viewed tab", async () => {
    applyLiveTabs(scope, [tabInfo({ status: "in_progress", lastSeq: 2 })]);
    const client = fakeClient(true);
    setViewing(scope, "t-1", true);
    let stop: (() => void) | null = null;
    try {
      stop = await attachCloudAgentTab(scope, "t-1", client);
      const options = client.subscribeSession.mock.calls[0]![3] as { onStatus: (value: { status: string }) => void };
      await markCloudAgentUnread(scope, "t-1", null);
      expect(getCloudAgents(scope).tabs[0]!.unread).toBe(true);

      options.onStatus({ status: "completed" });
      expect(getCloudAgents(scope).tabs[0]!.unread).toBe(true);
    } finally {
      stop?.();
      setViewing(scope, "t-1", false);
    }
  });

  it("does not flip unread when applyLiveTabs or applyLiveTab reports completed for a viewed tab", () => {
    applyLiveTabs(scope, [tabInfo({ status: "in_progress" })]);
    setViewing(scope, "t-1", true);
    try {
      applyLiveTabs(scope, [tabInfo({ status: "completed" })]);
      expect(getCloudAgents(scope).tabs[0]!.unread).toBe(false);

      applyLiveTab(scope, tabInfo({ status: "in_progress" }));
      applyLiveTab(scope, tabInfo({ status: "completed" }));
      expect(getCloudAgents(scope).tabs[0]!.unread).toBe(false);
    } finally {
      setViewing(scope, "t-1", false);
    }
  });

  it("cancels a pending offline read when the user explicitly marks the tab unread before reconnecting", async () => {
    applyLiveTabs(scope, [tabInfo({ status: "completed" })]);
    await markCloudAgentRead(scope, "t-1", null);
    await markCloudAgentUnread(scope, "t-1", null);

    const client = fakeClient(true);
    client.listAgentTabs.mockResolvedValue([tabInfo({ status: "completed" })]);
    await syncLiveTabs(scope, client);

    expect(client.markAgentTabRead).not.toHaveBeenCalled();
    expect(getCloudAgents(scope).tabs[0]!.unread).toBe(true);
  });
});

describe("the timer of a chat that stands at its limit", () => {
  const said = (seq: number): AgentEvent => ({ id: `e${seq}`, seq, sessionId: "s-1", tabId: "t-1", harness: "claude", ts: "2026-12-01T00:00:00Z", payload: { type: "assistant_text", text: "x" } });

  it("is told that a chat nobody looks at went on, by its turn or by what came after its transcript here", () => {
    mergeTabEvents("s-1", "t-1", [said(1), said(2)]);
    applyLiveTabs(scope, [tabInfo({ lastSeq: 2 })]);
    expect(cloudTabMovedOn("t-1")).toBe(false);
    applyLiveTabs(scope, [tabInfo({ lastSeq: 5 })]);
    expect(cloudTabMovedOn("t-1")).toBe(true);
    applyLiveTabs(scope, [tabInfo({ tabId: "t-2", lastSeq: 0, status: "in_progress" })]);
    expect(cloudTabMovedOn("t-2")).toBe(true);
  });

  it("ends when the chat's tab is closed, and only that one", () => {
    applyLiveTabs(scope, [tabInfo({ lastSeq: 1 }), tabInfo({ tabId: "t-2", lastSeq: 1 })]);
    for (const tabId of ["t-1", "t-2"]) armRemoteSessionAutoResume({ sessionId: "cloud:org-1:ws-1:s-1", tabId, resetsAtMs: Date.now() + 60_000, onFire: () => {} });
    applyLiveTabs(scope, [tabInfo({ tabId: "t-2", lastSeq: 1 })]);
    expect(getRemoteSessionAutoResume("cloud:org-1:ws-1:s-1", "t-1")).toBeNull();
    expect(getRemoteSessionAutoResume("cloud:org-1:ws-1:s-1", "t-2")?.status).toBe("armed");
    dropCloudAgents(scope);
    expect(getRemoteSessionAutoResume("cloud:org-1:ws-1:s-1", "t-2")).toBeNull();
  });
});
