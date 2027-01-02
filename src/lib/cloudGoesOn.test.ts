import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GOES_ON_GRACE_MS, GOES_ON_KNOWN_MS } from "@terminalx/portable/goesOn";
import type { RuntimeSession, WorkspaceConnectionState } from "@terminalx/portable/workspace";
import type { AccountStatus, CloudWorkspaceListItem } from "@/lib/api";

// A cloud chat whose turn was cut off goes on by itself: until then nobody is called, and once its time has run out
// without a word from the runtime, the person is.

const mocks = vi.hoisted(() => ({
  api: { cloudWorkspaces: vi.fn(), cloudWorkspaceRepositories: vi.fn(), cloudAgentPurgeWorkspace: vi.fn(), cloudCatalogLoad: vi.fn(), cloudCatalogSave: vi.fn() },
  workspaceConnection: vi.fn(),
  status: null as unknown as AccountStatus,
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => undefined), convertFileSrc: (path: string) => path, Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => undefined) }));
vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  api: mocks.api,
  workspaceConnection: mocks.workspaceConnection,
  hasWorkspaceConnection: () => true,
  closeWorkspaceConnection: vi.fn(),
}));
vi.mock("@/lib/account", () => ({
  useAccount: () => ({ status: mocks.status, ready: true, busy: false }),
  getAccount: () => ({ status: mocks.status, ready: true, busy: false }),
  subscribeAccount: () => () => undefined,
  refreshAccount: vi.fn(),
}));

const ORG = "org-a";
const WS = "ws-1";
const KEY = `cloud:${ORG}:${WS}:s1`;

const chat = (status: string, tab: Record<string, unknown> = {}, fields: Record<string, unknown> = {}) =>
  ({ id: "s1", projectPath: "/w", cwd: "/w", title: "Fix the build", created: "2026-10-01T10:00:00.000Z", modified: "2026-10-01T11:00:00.000Z", archived: false, pinned: false, activeTab: "t1",
    tabs: [{ id: "t1", harness: "claude", title: null, model: "opus", permissionMode: "default", status, created: "", modified: "", hasMessages: true, ...tab }], ...fields }) as unknown as RuntimeSession;

/** A runtime this window is connected to, which sends its list of sessions as it changes. */
function runtime() {
  const state = { state: "connected", runtimeGeneration: 1, runtimeVersion: "1", capabilities: ["session/1", "session/2"], authority: "manage" } as unknown as WorkspaceConnectionState;
  const listeners = new Set<(sessions: RuntimeSession[]) => void>();
  let sessions = [chat("in_progress")];
  const client = {
    connection: state,
    onState: (listener: (state: WorkspaceConnectionState) => void) => { listener(state); return () => undefined; },
    hasCapability: (capability: string) => ["session/1", "session/2"].includes(capability),
    listSessions: vi.fn(async () => sessions),
    listAgentTabs: vi.fn(async () => []),
    onSessions: (listener: (sessions: RuntimeSession[]) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    onNotification: () => () => undefined,
  };
  const sends = (...next: RuntimeSession[]) => { sessions = next; for (const listener of listeners) listener(next); };
  return { connection: { target: { kind: "cloud", organizationId: ORG, workspaceId: WS }, client, activate: vi.fn(async () => undefined), close: vi.fn() }, sends };
}

const passes = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

async function boot() {
  vi.resetModules();
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  (await import("./appWindow")).setAppWindowForTest("main");
  const catalog = await import("./cloudCatalog");
  await catalog.ingestCloudList({ workspaces: [{ workspace: { id: WS, orgId: ORG, name: WS, provider: "box", state: "ready", accessMode: "organization", createdAt: 1, updatedAt: 10, releaseDisposition: null, authority: "manage" }, latestOperation: null } as unknown as CloudWorkspaceListItem] }, ORG);
  const held = runtime();
  mocks.workspaceConnection.mockResolvedValue(held.connection);
  const { bootCloudSessions } = await import("./cloudSessions");
  const { retainCloudConnection } = await import("./cloudConnections");
  const dashboard = await import("./cloudDashboard");
  const notify = await import("./notify");
  bootCloudSessions();
  notify.startNotifications();
  await retainCloudConnection({ orgId: ORG, workspaceId: WS }, "connect");
  // Every notice ever shown for the chat, also one that is gone by now.
  const seen = new Map<string, string>();
  renderHook(() => { for (const notice of notify.useNotices()) if (notice.sessionId === KEY) seen.set(notice.id, notice.kind); });
  await passes(0);
  const row = () => dashboard.getCloudDashboard().find((session) => session.key === KEY);
  return { ...held, notices: () => [...seen.values()], row, mark: () => dashboard.cloudSessionMark(row()!) };
}

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers({ now: Date.parse("2026-10-01T12:00:00Z") });
  mocks.api.cloudAgentPurgeWorkspace.mockResolvedValue({ removed: false, unsentCommands: 0, cachedTabs: 0 });
  mocks.status = {
    state: "signed-in", identity: { name: "Ann", email: "ann@example.com", organization: "Acme", organizationId: ORG }, expiresAt: null, lastError: null, context: { scope: "s", revision: "s:1" },
    organizations: [{ id: ORG, name: "Acme", role: "admin", isPersonal: false, cloud: { enabled: true, flags: {} } }],
  } as unknown as AccountStatus;
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe("a cloud chat that goes on by itself", () => {
  it("calls nobody, though it waits a moment before its time is known, and is at work until it goes on", async () => {
    const { sends, notices, mark } = await boot();
    expect(mark()).toBe("in_progress");
    act(() => sends(chat("waiting")));
    await passes(500);
    act(() => sends(chat("waiting", { goesOnAt: Date.now() + 60_000 })));
    await passes(GOES_ON_KNOWN_MS + 50_000);
    expect([mark(), notices()]).toEqual(["in_progress", []]);
    act(() => sends(chat("in_progress")));
    await passes(GOES_ON_GRACE_MS * 2);
    expect([mark(), notices()]).toEqual(["in_progress", []]);
  });

  it("needs the person, and says so once, when its time has run out without a word", async () => {
    const { sends, notices, mark, row } = await boot();
    const goesOnAt = Date.now() + 10_000;
    act(() => sends(chat("waiting", { goesOnAt }, { rowStatus: { tabs: [{ status: "in_progress", activity: "going_on" }] } })));
    await passes(10_000 + GOES_ON_GRACE_MS - 1);
    expect([mark(), row()!.rowStatus?.tabs[0].activity, notices()]).toEqual(["in_progress", "going_on", []]);
    await passes(1 + GOES_ON_KNOWN_MS);
    expect([mark(), row()!.rowStatus, notices()]).toEqual(["waiting", undefined, ["waiting"]]);
    // The runtime's next answers still name the old time: nothing moves, and nobody is called again.
    await passes(60_000);
    expect([mark(), notices()]).toEqual(["waiting", ["waiting"]]);
  });

  it("is told in a moment when it waits for the person after all", async () => {
    const { sends, notices } = await boot();
    act(() => sends(chat("waiting")));
    await passes(GOES_ON_KNOWN_MS);
    expect(notices()).toEqual(["waiting"]);
  });

  it("is told as failed, not as waiting or finished, when its turn failed, whichever is known first", async () => {
    for (const first of [{ status: "waiting" }, { status: "waiting", turnFailed: true }, { status: "completed", turnFailed: true }]) {
      const { sends, notices, mark } = await boot();
      act(() => sends(chat(first.status, first)));
      await passes(500);
      act(() => sends(chat("waiting", { turnFailed: true })));
      await passes(GOES_ON_KNOWN_MS);
      expect([mark(), notices()], JSON.stringify(first)).toEqual(["completed", ["failed"]]);
      cleanup();
    }
  });
});
